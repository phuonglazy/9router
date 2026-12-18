// Ensure proxyFetch is loaded to patch globalThis.fetch
import "open-sse/index.js";

import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { getConnectionTokenSummary } from "@/lib/usageDb";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { refreshWebLoginProfileCookies } from "open-sse/services/webLogin.js";
import { isUnrecoverableRefreshError } from "open-sse/services/tokenRefresh.js";
import { getExecutor } from "open-sse/executors/index.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import REGISTRY from "open-sse/providers/registry/index.js";
import {
  USAGE_APIKEY_PROVIDERS,
  USAGE_COOKIE_PROVIDERS,
} from "@/shared/constants/providers";
import { isLeaseConnection } from "open-sse/services/minimaxCodeLease.js";
import { releaseRateLimitFromUsage } from "@/sse/services/auth.js";

export const dynamic = "force-dynamic";

function isUsageApikeyProvider(providerId) {
  if (Array.isArray(USAGE_APIKEY_PROVIDERS)) {
    return USAGE_APIKEY_PROVIDERS.includes(providerId);
  }
  return Array.isArray(REGISTRY) && REGISTRY.some((r) => r.id === providerId && Boolean(r.features?.usageApikey));
}

function isUsageCookieProvider(providerId) {
  if (Array.isArray(USAGE_COOKIE_PROVIDERS) && USAGE_COOKIE_PROVIDERS.includes(providerId)) {
    return true;
  }
  if (
    Array.isArray(REGISTRY) &&
    REGISTRY.some((r) => r.id === providerId && Boolean(r.features?.usageCookie))
  ) {
    return true;
  }
  return providerId === "gemini-web" || providerId === "muse-web";
}

// Detect auth-expired messages returned by usage providers instead of throwing
const AUTH_EXPIRED_PATTERNS = ["expired", "authentication", "unauthorized", "401", "re-authorize"];
function isAuthExpiredMessage(usage) {
  if (!usage?.message) return false;
  const msg = usage.message.toLowerCase();
  return AUTH_EXPIRED_PATTERNS.some((p) => msg.includes(p));
}

/**
 * Refresh credentials using executor and update database
 * @param {boolean} force - Skip needsRefresh check and always attempt refresh
 * @returns Promise<{ connection, refreshed: boolean }>
 */
export async function refreshAndUpdateCredentials(connection, force = false, proxyOptions = null) {
  // Re-read latest tokens: OpenAI rotates the refresh token on every refresh, and
  // refreshing with a stale snapshot (reuse) revokes the whole session → account logout.
  const latest = connection.id ? await getProviderConnectionById(connection.id) : null;
  if (latest) connection = latest;

  const executor = getExecutor(connection.provider);

  // Build credentials object from connection
  const credentials = {
    accessToken: connection.accessToken,
    refreshToken: connection.refreshToken,
    idToken: connection.idToken,
    expiresAt: connection.expiresAt || connection.tokenExpiresAt,
    lastRefreshAt: connection.lastRefreshAt,
    connectionId: connection.id,
    providerSpecificData: connection.providerSpecificData,
    // For GitHub
    copilotToken: connection.providerSpecificData?.copilotToken,
    copilotTokenExpiresAt: connection.providerSpecificData?.copilotTokenExpiresAt,
  };

  // Check if refresh is needed (skip when force=true)
  const needsRefresh = force || executor.needsRefresh(credentials);

  if (!needsRefresh) {
    return { connection, refreshed: false };
  }

  // Use executor's refreshCredentials method (with optional proxy)
  const refreshResult = await executor.refreshCredentials(credentials, console, proxyOptions);

  // Refresh token reused/invalidated — token family is revoked; do not continue with the dead token.
  if (refreshResult && isUnrecoverableRefreshError(refreshResult)) {
    throw new Error("Refresh token invalid or reused. Please re-authorize the connection.");
  }

  if (!refreshResult) {
    // Refresh failed but we still have an accessToken — try with existing token
    if (connection.accessToken) {
      return { connection, refreshed: false };
    }
    throw new Error("Failed to refresh credentials. Please re-authorize the connection.");
  }

  // Build update object
  const now = new Date().toISOString();
  const updateData = {
    updatedAt: now,
  };

  // Update accessToken if present
  if (refreshResult.accessToken) {
    updateData.accessToken = refreshResult.accessToken;
  }

  // Update refreshToken if present
  if (refreshResult.refreshToken) {
    updateData.refreshToken = refreshResult.refreshToken;
  }

  if (refreshResult.idToken) {
    updateData.idToken = refreshResult.idToken;
  }

  if (refreshResult.lastRefreshAt) {
    updateData.lastRefreshAt = refreshResult.lastRefreshAt;
  }

  // Update token expiry
  if (refreshResult.expiresIn) {
    updateData.expiresAt = new Date(Date.now() + refreshResult.expiresIn * 1000).toISOString();
    updateData.expiresIn = refreshResult.expiresIn;
  } else if (refreshResult.expiresAt) {
    updateData.expiresAt = refreshResult.expiresAt;
  }

  // Handle provider-specific data (copilotToken for GitHub, etc.)
  const providerSpecificUpdates = {
    ...(refreshResult.providerSpecificData || {}),
    ...(refreshResult.copilotToken ? { copilotToken: refreshResult.copilotToken } : {}),
    ...(refreshResult.copilotTokenExpiresAt ? { copilotTokenExpiresAt: refreshResult.copilotTokenExpiresAt } : {}),
  };
  if (Object.keys(providerSpecificUpdates).length > 0) {
    updateData.providerSpecificData = {
      ...(connection.providerSpecificData || {}),
      ...providerSpecificUpdates,
    };
  }

  // Update database
  await updateProviderConnection(connection.id, updateData);

  // Return updated connection
  const updatedConnection = {
    ...connection,
    ...updateData,
    providerSpecificData: updateData.providerSpecificData || connection.providerSpecificData,
  };

  return {
    connection: updatedConnection,
    refreshed: true,
  };
}

/**
 * GET /api/usage/[connectionId] - Get usage data for a specific connection
 */
export async function GET(request, { params }) {
  let connection;
  try {
    const { connectionId } = await params;
    const force = new URL(request.url).searchParams.get("force") === "1";


    // Get connection from database
    connection = await getProviderConnectionById(connectionId);
    if (!connection) {
      return Response.json({ error: "Connection not found" }, { status: 404 });
    }

    // Allow OAuth connections, plus whitelisted apikey providers (glm/minimax/kiro/...)
    // Kiro's headless api-key flow persists authType "api_key" (underscore) while
    // generic apikey providers persist "apikey" — accept both spellings here.
    const isOAuth = connection.authType === "oauth";
    const isApikeyAuth =
      connection.authType === "apikey" || connection.authType === "api_key";
    const isApikeyEligible =
      isApikeyAuth && isUsageApikeyProvider(connection.provider);
    const isCookieEligible =
      (connection.authType === "cookie" || connection.authType === "apikey") &&
      isUsageCookieProvider(connection.provider);
    // Lease connections borrow the desktop app's token inside the usage handler.
    const isLease = isLeaseConnection(connection);

    if (!isOAuth && !isApikeyEligible && !isCookieEligible && !isLease) {
      return Response.json({ message: "Usage not available for this connection" });
    }

    // Resolve connection proxy config; force strictProxy=false so quota/refresh fall back to direct on failure
    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData);
    const proxyOptions = {
      connectionProxyEnabled: proxyConfig.connectionProxyEnabled === true,
      connectionProxyUrl: proxyConfig.connectionProxyUrl || "",
      connectionNoProxy: proxyConfig.connectionNoProxy || "",
      vercelRelayUrl: proxyConfig.vercelRelayUrl || "",
      strictProxy: false,
    };

    // Refresh credentials only for OAuth connections (apikey has no token refresh)
    if (isOAuth) {
      try {
        const result = await refreshAndUpdateCredentials(connection, false, proxyOptions);
        connection = result.connection;
      } catch (refreshError) {
        console.error("[Usage API] Credential refresh failed:", refreshError);
        return Response.json({
          error: `Credential refresh failed: ${refreshError.message}`
        }, { status: 401 });
      }
    }

    // A 429-limited account needs a fresh read (not the cached one) to prove its quota is back.
    const isRateLimited = Number(connection.errorCode) === 429;
    const readOptions = { force: force || isRateLimited };
    const readStartedAt = Date.now();

    // Fetch usage from provider API
    const isGeminiWeb = connection.provider === "gemini-web";
    const isMuseWeb = connection.provider === "muse-web";
    const isWebUsageWithLocalStats = isGeminiWeb || isMuseWeb;
    const localTokenStats = isWebUsageWithLocalStats
      ? await getConnectionTokenSummary(connection.id, connection.provider).catch(() => null)
      : null;
    const psd = connection.providerSpecificData || {};
    const profileName =
      psd.profile || (psd.authMethod === "web-login" ? "default" : null);

    const onCookieRotated = isWebUsageWithLocalStats
      ? async (updatedCookie) => {
          connection.apiKey = updatedCookie;
          await updateProviderConnection(connection.id, {
            apiKey: updatedCookie,
            testStatus: "active",
            lastError: null,
            lastErrorAt: null,
          }).catch(() => {});
        }
      : null;

    const onProfileCookieRefresh =
      isGeminiWeb && profileName
        ? async (requestedProfile) =>
            refreshWebLoginProfileCookies("gemini-web", requestedProfile || profileName)
        : null;

    let usage = await getUsageForProvider(connection, proxyOptions, {
      ...readOptions,
      localTokenStats,
      onCookieRotated,
      onProfileCookieRefresh,
    });

    if (
      isGeminiWeb &&
      usage?.detectedTier &&
      usage.detectedTier !== connection.providerSpecificData?.detectedGeminiTier
    ) {
      await updateProviderConnection(connection.id, {
        providerSpecificData: {
          ...(connection.providerSpecificData || {}),
          detectedGeminiTier: usage.detectedTier,
          geminiTierUpdatedAt: new Date().toISOString(),
        },
        ...(connection.testStatus === "expired" ? { testStatus: "active", lastError: null } : {}),
      }).catch(() => {});
    }

    // If provider returned an auth-expired message instead of throwing,
    // force-refresh token and retry once (OAuth only)
    if (isOAuth && isAuthExpiredMessage(usage) && connection.refreshToken) {
      try {
        const retryResult = await refreshAndUpdateCredentials(connection, true, proxyOptions);
        connection = retryResult.connection;
        usage = await getUsageForProvider(connection, proxyOptions, readOptions);
      } catch (retryError) {
        console.warn(`[Usage] ${connection.provider}: force refresh failed: ${retryError.message}`);
      }
    }

    if (isRateLimited) {
      try {
        await releaseRateLimitFromUsage(connection.id, usage, readStartedAt);
      } catch (error) {
        console.warn(`[Usage] ${connection.provider}: failed to release 429 lock: ${error.message}`);
      }
    }

    return Response.json(usage);
  } catch (error) {
    const provider = connection?.provider ?? "unknown";
    console.warn(`[Usage] ${provider}: ${error.message}`);
    return Response.json({ error: error.message }, { status: 500 });
  }
}
