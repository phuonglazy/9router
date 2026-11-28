// Usage & Plan Tier Fetcher for `gemini-web` (`https://gemini.google.com/usage`).
//
// Fast-Path architecture (<400ms):
// 1. Queries Google's Relay persisted query `UsagePageQuery`
//    (`2/oee4e7iJB+YlSRDtGuxpv36rfWVddgii370z2JvCuVM=`) directly over `geminiWebFetch`
//    using `Cookie` + `SAPISIDHASH` without downloading the 921 KB `/usage` HTML first.
// 2. Only downloads `/usage` HTML when verifying Free-tier `featureGates`
//    (`PERMISSION_DENIED` code 7) or falling back to `M9l3o` (`OmakaseGateway`).
// 3. Auto-recovers expired `__Secure-1PSIDTS` cookies via `RotateCookies` and,
//    if that fails, via headless browser profile refresh (`onProfileCookieRefresh`).

import { createHash } from "node:crypto";
import { geminiWebFetch } from "../../executors/gemini-web/httpClient.js";
import {
  getOrCreateAccountState,
  rotateAccountCookies,
} from "../../executors/gemini-web/accountState.js";
import {
  APP_PAGE_HEADERS,
  GEMINI_BASE_URL,
  makeSapisidHash,
  parseGeminiAppPage,
  REQUEST_BL_PARAM,
} from "../../executors/gemini-web/protocol.js";
import {
  normalizeGeminiValidationCookie,
  parseGeminiCookieMap,
  serializeCookieMap,
} from "../../utils/geminiCookies.js";
import {
  mapGoogleSubscriptionTier,
  resolveGeminiTierInfo,
} from "../../utils/geminiTier.js";

export const GEMINI_USAGE_PAGE_URL = "https://gemini.google.com";
export const USAGE_PERSISTED_QUERY_ID = "2/oee4e7iJB+YlSRDtGuxpv36rfWVddgii370z2JvCuVM=";
export const CACHE_TTL_MS = 60_000;
const NETWORK_TIMEOUT_MS = 8000;

const USAGE_QUERY_VARIABLES = {
  g1Request: {
    entrypoints: [
      "GEMINI_USAGE_SETTINGS_UPGRADE_BANNER",
      "GEMINI_USAGE_SETTINGS_AI_CREDITS_UPSELL_CARD",
      "GEMINI_USAGE_SETTINGS_UPGRADE_AND_CREDITS_BANNER",
    ],
  },
  workspaceRequest: {
    recommendationsForSurfaceRequests: [
      {
        recommendationSurface: {
          rpOnramp: "GEMINI_CHAT_USAGE_LIMITS_UPSELL",
          version: "1",
        },
        maxRecommendationCount: 1,
      },
    ],
  },
};

const M9L3O_PATTERN = /"M9l3o"\s*:\s*"([^"]+)"/;
const GRUAPD_PATTERN = /"GruApd"\s*:\s*"([^"]+)"/;
const LZ8RBB_LOGGED_IN_PATTERN = /"Lz8rbb"\s*:\s*true/;

// connectionKey -> { expiresAt, parsedGraphql, parsedGraphqlDetectedTier }
const usageCache = new Map();
// connectionKey -> Promise
const inFlightRequests = new Map();

export function resetGeminiWebUsageCacheForTests() {
  usageCache.clear();
  inFlightRequests.clear();
}

function accountPrefix(authUser) {
  if (
    authUser === null ||
    authUser === undefined ||
    authUser === "" ||
    authUser === 0 ||
    authUser === "0"
  ) {
    return "";
  }
  return `/u/${encodeURIComponent(String(authUser))}`;
}

export function parseResetTime(raw) {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        const ms = num > 1e12 ? num : num * 1000;
        return new Date(ms).toISOString();
      }
    }
    const parsedDate = new Date(trimmed);
    if (Number.isFinite(parsedDate.getTime())) {
      return parsedDate.toISOString();
    }
    return null;
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === "object") {
    const sec = raw.seconds ?? raw.unixSeconds ?? null;
    if (sec !== null && sec !== undefined && Number.isFinite(Number(sec))) {
      return new Date(Number(sec) * 1000).toISOString();
    }
    if (typeof raw.isoString === "string") {
      return parseResetTime(raw.isoString);
    }
    if (typeof raw.timestamp === "string" || typeof raw.timestamp === "number") {
      return parseResetTime(raw.timestamp);
    }
  }
  return null;
}

function collectJsonObjects(rawText) {
  const cleaned = String(rawText || "")
    .replace(/^\)\]\}'\s*/, "")
    .trim();
  if (!cleaned) return [];

  const results = [];
  const pushItem = (item) => {
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item)) {
      for (const sub of item) pushItem(sub);
      return;
    }
    results.push(item);
    if (typeof item.graphqlJson === "string" && item.graphqlJson.trim()) {
      try {
        pushItem(JSON.parse(item.graphqlJson));
      } catch {
        // ignore nested parse error
      }
    }
  };

  try {
    pushItem(JSON.parse(cleaned));
    return results;
  } catch {
    for (const line of cleaned.split(/\r?\n/)) {
      const trimmed = line.trim().replace(/^\)\]\}'\s*/, "");
      if (!trimmed) continue;
      try {
        pushItem(JSON.parse(trimmed));
      } catch {
        // ignore unparseable line
      }
    }
    return results;
  }
}

/**
 * Parse Google's Relay `UsagePageQuery` response (handles XSSI prefix `)]}'`,
 * `@defer` arrays, nested `extensions.status.details`, and `OmakaseGateway` `{ graphqlJson }` wrappers).
 */
export function parseGeminiUsageGraphqlResponse(rawText) {
  const payloads = collectJsonObjects(rawText);
  let subscriptionTier = null;
  let featureGates = null;
  let accountAttributes = null;
  let overageCredits = 0;
  let isUnauthenticated = false;
  let isPermissionDenied = false;
  const poolsByType = new Map();

  for (const payload of payloads) {
    const viewer = payload?.data?.viewer || payload?.viewer || null;
    if (viewer && typeof viewer === "object") {
      if (viewer.status?.featureGates && typeof viewer.status.featureGates === "object") {
        featureGates = { ...(featureGates || {}), ...viewer.status.featureGates };
      }
      if (
        viewer.status?.accountAttributes &&
        typeof viewer.status.accountAttributes === "object"
      ) {
        accountAttributes = {
          ...(accountAttributes || {}),
          ...viewer.status.accountAttributes,
        };
      }

      const usageSources = [
        viewer.rpcs?.getUsageInfo,
        viewer.if_extra_usage_enabled?.rpcs?.getUsageInfo,
      ];
      for (const info of usageSources) {
        if (!info || typeof info !== "object") continue;
        if (info.subscriptionTier && !subscriptionTier) {
          subscriptionTier = info.subscriptionTier;
        }
        if (Array.isArray(info.pools)) {
          for (const pool of info.pools) {
            if (!pool || typeof pool !== "object") continue;
            const poolType = String(pool.poolType || "").trim();
            if (!poolType) continue;
            poolsByType.set(poolType, { ...(poolsByType.get(poolType) || {}), ...pool });
            if (poolType === "OVERAGE_CREDITS") {
              const rem = Number(
                pool.remainingCredits ?? pool.credits?.remainingCredits ?? 0
              );
              if (Number.isFinite(rem) && rem > 0) {
                overageCredits = rem;
              }
            }
          }
        }
      }
    }

    if (Array.isArray(payload?.errors)) {
      for (const err of payload.errors) {
        if (!err || typeof err !== "object") continue;
        const statusObj =
          err.extensions?.status && typeof err.extensions.status === "object"
            ? err.extensions.status
            : null;
        const code = statusObj?.code ?? err.extensions?.code ?? err.code;
        const details = Array.isArray(statusObj?.details) ? statusObj.details : [];
        const bardCode = String(
          err.extensions?.bard_error_code ??
            err.extensions?.bardErrorCode ??
            details.find((d) => d?.metadata?.bard_error_code)?.metadata?.bard_error_code ??
            ""
        ).trim();
        const msg = String(statusObj?.message || err.message || "").toUpperCase();

        const hasUnauthDetail = details.some((d) => {
          const dCode = d?.code;
          const dReason = String(d?.reason || "").toUpperCase();
          const dBard = String(d?.metadata?.bard_error_code || "").trim();
          return (
            dCode === 16 ||
            dCode === "UNAUTHENTICATED" ||
            dBard === "1016" ||
            dReason.includes("UNAUTHENTICATED") ||
            dReason.includes("MISSING_CREDENTIALS")
          );
        });

        const hasPermDeniedDetail = details.some((d) => {
          const dCode = d?.code;
          const dReason = String(d?.reason || "").toUpperCase();
          return (
            dCode === 7 ||
            dCode === "PERMISSION_DENIED" ||
            dReason.includes("PERMISSION_DENIED")
          );
        });

        if (
          code === 16 ||
          code === "UNAUTHENTICATED" ||
          bardCode === "1016" ||
          hasUnauthDetail ||
          msg.includes("UNAUTHENTICATED") ||
          msg.includes("MISSING REQUIRED AUTHENTICATION CREDENTIAL")
        ) {
          isUnauthenticated = true;
        }
        if (
          code === 7 ||
          code === "PERMISSION_DENIED" ||
          hasPermDeniedDetail ||
          msg.includes("PERMISSION_DENIED") ||
          msg.includes("CALLER DOES NOT HAVE PERMISSION")
        ) {
          isPermissionDenied = true;
        }
      }
    }
  }

  // If primary getUsageInfo succeeded (subscriptionTier or quota pools present),
  // clear isUnauthenticated so secondary @defer errors don't trigger redundant cookie rotation.
  if (Boolean(subscriptionTier) || poolsByType.size > 0) {
    isUnauthenticated = false;
  }

  return {
    subscriptionTier,
    pools: [...poolsByType.values()],
    overageCredits,
    featureGates,
    accountAttributes,
    isUnauthenticated,
    isPermissionDenied,
  };
}

function computeCookieFingerprint(cookieMap) {
  const psid = String(cookieMap?.get("__Secure-1PSID") || "");
  const sapisid = String(
    cookieMap?.get("SAPISID") ||
      cookieMap?.get("__Secure-1PAPISID") ||
      cookieMap?.get("__Secure-3PAPISID") ||
      ""
  );
  return createHash("sha256")
    .update(`${psid}|${sapisid}`)
    .digest("hex")
    .slice(0, 16);
}

function buildTokenCounterRow({
  usedTokens = 0,
  promptTokens = 0,
  completionTokens = 0,
  requests = 0,
  colorPercentage = 100,
  emptyMessage = "",
}) {
  const safeUsed = Number.isFinite(usedTokens) && usedTokens >= 0 ? usedTokens : 0;
  const safePrompt = Number.isFinite(promptTokens) && promptTokens >= 0 ? promptTokens : 0;
  const safeCompletion =
    Number.isFinite(completionTokens) && completionTokens >= 0 ? completionTokens : 0;
  const safeReqs = Number.isFinite(requests) && requests >= 0 ? requests : 0;
  const hasSplit = safePrompt > 0 || safeCompletion > 0;

  return {
    used: safeUsed,
    total: 0,
    isUsageCounter: true,
    unit: "tokens",
    remainingPercentage: 100,
    colorPercentage,
    counterLabel: `${safeReqs} reqs`,
    counterDetail: hasSplit
      ? `Input: ${safePrompt.toLocaleString()} · Output: ${safeCompletion.toLocaleString()} · ${safeReqs} reqs`
      : `${safeUsed.toLocaleString()} tokens · ${safeReqs} reqs`,
    emptyMessage,
  };
}

function buildExpiredSessionQuotas(localTokenStats) {
  return {
    "Tokens (24h)": buildTokenCounterRow({
      usedTokens: Number(localTokenStats?.tokens24h || 0),
      promptTokens: Number(localTokenStats?.promptTokens24h || 0),
      completionTokens: Number(localTokenStats?.completionTokens24h || 0),
      requests: Number(localTokenStats?.requests24h || 0),
      colorPercentage: 50,
      emptyMessage: "Phiên hết hạn · Login lại",
    }),
    "Tokens (7d)": buildTokenCounterRow({
      usedTokens: Number(localTokenStats?.tokens7d || 0),
      promptTokens: Number(localTokenStats?.promptTokens7d || 0),
      completionTokens: Number(localTokenStats?.completionTokens7d || 0),
      requests: Number(localTokenStats?.requests7d || 0),
      colorPercentage: 50,
      emptyMessage: "Phiên hết hạn · Login lại",
    }),
  };
}

function buildExpiredSessionResult(tierInfo, localTokenStats) {
  return {
    plan: tierInfo.planTitle || "Gemini Web",
    detectedTier: null,
    tierMode: tierInfo.mode,
    effectiveTier: tierInfo.effectiveTier,
    downgradeWarning: false,
    sessionExpired: true,
    quotas: buildExpiredSessionQuotas(localTokenStats),
  };
}

function buildUsageQuotas(parsedGraphql, localTokenStats) {
  const quotas = {};

  for (const pool of parsedGraphql?.pools || []) {
    if (!pool || typeof pool !== "object") continue;
    const rawPct =
      typeof pool.percentageUsed === "number"
        ? pool.percentageUsed
        : typeof pool.gxu?.percentageUsed === "number"
          ? pool.gxu.percentageUsed
          : null;
    if (rawPct === null || !Number.isFinite(rawPct)) continue;

    const usedPct = Math.max(0, Math.min(100, Math.round(rawPct * 100)));
    const resetAt = parseResetTime(
      pool.gxu?.windowRefreshesAt ?? pool.windowRefreshesAt ?? null
    );

    if (pool.poolType === "GXU_FIVE_HOURLY") {
      quotas["Current usage (5h)"] = {
        used: usedPct,
        total: 100,
        remainingPercentage: 100 - usedPct,
        unit: "%",
        resetAt,
      };
    } else if (pool.poolType === "GXU_WEEKLY") {
      quotas["Weekly limit (7d)"] = {
        used: usedPct,
        total: 100,
        remainingPercentage: 100 - usedPct,
        unit: "%",
        resetAt,
      };
    }
  }

  const hasGooglePools = Boolean(
    quotas["Current usage (5h)"] || quotas["Weekly limit (7d)"]
  );

  if ((parsedGraphql?.overageCredits || 0) > 0) {
    quotas["AI Credits"] = {
      used: 0,
      total: Number(parsedGraphql.overageCredits),
      isCreditBalance: true,
      currency: "credits",
    };
  }

  quotas["Tokens (24h)"] = buildTokenCounterRow({
    usedTokens: Number(localTokenStats?.tokens24h || 0),
    promptTokens: Number(localTokenStats?.promptTokens24h || 0),
    completionTokens: Number(localTokenStats?.completionTokens24h || 0),
    requests: Number(localTokenStats?.requests24h || 0),
    colorPercentage: 100,
    emptyMessage: hasGooglePools ? "24h · Gemini Web" : "Free tier · 24h",
  });

  if (!hasGooglePools) {
    quotas["Tokens (7d)"] = buildTokenCounterRow({
      usedTokens: Number(localTokenStats?.tokens7d || 0),
      promptTokens: Number(localTokenStats?.promptTokens7d || 0),
      completionTokens: Number(localTokenStats?.completionTokens7d || 0),
      requests: Number(localTokenStats?.requests7d || 0),
      colorPercentage: 100,
      emptyMessage: "Free tier · 7d",
    });
  }

  return quotas;
}

async function executeUsageGraphqlQuery({
  state,
  prefix,
  authUser,
  oxygenUrl = null,
  gruApd = null,
  proxyOptions = null,
}) {
  const cookieHeader = serializeCookieMap(state.cookieMap);
  const sapisidHash = makeSapisidHash(state.cookieMap);

  // Transport 1: Optional Oxygen / OmakaseGateway endpoint if M9l3o is a full https:// URL
  if (typeof oxygenUrl === "string" && /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}/i.test(oxygenUrl)) {
    try {
      const origin = new URL(oxygenUrl).origin;
      const rpcUrl = `${origin}/$rpc/gdm.geminiapp.hydrofoil.omakase.OmakaseGateway/ExecuteGraphqlHttp`;
      const oxygenHeaders = {
        "content-type": "application/json",
        accept: "application/json",
        origin: GEMINI_USAGE_PAGE_URL,
        referer: `${GEMINI_USAGE_PAGE_URL}${prefix}/usage`,
        "user-agent": APP_PAGE_HEADERS["user-agent"],
        "x-goog-authuser": String(authUser ?? 0),
        ...(state.serverToken ? { "x-server-token": state.serverToken } : {}),
        ...(gruApd ? { "x-goog-ext-525005358-jspb": gruApd } : {}),
        ...(sapisidHash ? { authorization: sapisidHash } : {}),
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
      };
      const oxygenBody = JSON.stringify({
        persistedQueryId: USAGE_PERSISTED_QUERY_ID,
        operationName: "UsagePageQuery",
        variablesJson: JSON.stringify(USAGE_QUERY_VARIABLES),
      });
      const res = await geminiWebFetch(
        rpcUrl,
        {
          method: "POST",
          headers: oxygenHeaders,
          body: oxygenBody,
          signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
        },
        proxyOptions
      );
      if (res.ok) {
        return await res.text();
      }
    } catch {
      // Fallback to Boq executeQuery below
    }
  }

  // Transport 2: Standard Boq GraphQL executeQuery endpoint (Fast-Path)
  const queryUrl = `${GEMINI_BASE_URL}${prefix}/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery?query_signature=${encodeURIComponent(
    USAGE_PERSISTED_QUERY_ID
  )}&variables=${encodeURIComponent(JSON.stringify(USAGE_QUERY_VARIABLES))}`;

  const boqHeaders = {
    ...APP_PAGE_HEADERS,
    accept: "application/json, text/plain, */*",
    origin: GEMINI_USAGE_PAGE_URL,
    referer: `${GEMINI_USAGE_PAGE_URL}${prefix}/usage`,
    "x-same-domain": "1",
    ...(sapisidHash ? { authorization: sapisidHash } : {}),
    ...(prefix ? { "x-goog-authuser": String(authUser) } : {}),
    ...(cookieHeader ? { cookie: cookieHeader } : {}),
  };

  const res = await geminiWebFetch(
    queryUrl,
    {
      method: "GET",
      headers: boqHeaders,
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    },
    proxyOptions
  );

  if (res.status === 401 || res.status === 403) {
    const err = new Error(`Gemini executeQuery rejected session cookies (HTTP ${res.status})`);
    err.status = 401;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`Gemini executeQuery returned HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  return await res.text();
}

function checkViewerLoggedIn(html, parsedPage) {
  return (
    LZ8RBB_LOGGED_IN_PATTERN.test(String(html || "")) ||
    Boolean(parsedPage?.isAuthenticated || parsedPage?.email || parsedPage?.snlm0e)
  );
}

async function fetchUsagePageBootstrap(state, prefix, proxyOptions) {
  const pageRes = await geminiWebFetch(
    `${GEMINI_BASE_URL}${prefix}/usage`,
    {
      method: "GET",
      headers: {
        ...APP_PAGE_HEADERS,
        cookie: serializeCookieMap(state.cookieMap),
      },
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    },
    proxyOptions
  );

  if (pageRes.status === 401 || pageRes.status === 403) {
    return { status: pageRes.status, html: "", parsedPage: null, isViewerLoggedIn: false };
  }
  if (!pageRes.ok) {
    return { status: pageRes.status, html: "", parsedPage: null, isViewerLoggedIn: false };
  }
  const html = await pageRes.text();
  const parsedPage = parseGeminiAppPage(html);
  const isViewerLoggedIn = checkViewerLoggedIn(html, parsedPage);
  if (isViewerLoggedIn && parsedPage) {
    if (parsedPage.snlm0e) state.snlm0e = parsedPage.snlm0e;
    if (parsedPage.email) state.email = parsedPage.email;
    if (parsedPage.sid) state.sid = parsedPage.sid;
    if (parsedPage.serverToken) state.serverToken = parsedPage.serverToken;
    if (parsedPage.apiKey) state.apiKey = parsedPage.apiKey;
    if (parsedPage.bl) state.bl = parsedPage.bl || REQUEST_BL_PARAM;
    state.metadataFetchedAt = Date.now();
  }
  return { status: pageRes.status, html, parsedPage, isViewerLoggedIn };
}

/**
 * Fetch live quota & tier info for a `gemini-web` connection.
 */
export async function getGeminiWebUsage(
  connection,
  proxyOptions = null,
  {
    force = false,
    localTokenStats = null,
    onCookieRotated = null,
    onProfileCookieRefresh = null,
  } = {}
) {
  const connId = connection?.id || "default";
  const psd = connection?.providerSpecificData || {};
  const initialTierInfo = resolveGeminiTierInfo(psd);

  const normalizedCookie = normalizeGeminiValidationCookie(
    String(connection?.apiKey || psd?.cookie || "")
  );
  const cookieMap = parseGeminiCookieMap(normalizedCookie);
  if (!normalizedCookie || !cookieMap.get("__Secure-1PSID")) {
    return buildExpiredSessionResult(initialTierInfo, localTokenStats);
  }

  const currentFingerprint = computeCookieFingerprint(cookieMap);
  const now = Date.now();
  const cached = usageCache.get(connId);
  if (
    !force &&
    cached &&
    cached.expiresAt > now &&
    cached.cookieFingerprint === currentFingerprint
  ) {
    const tierInfo = resolveGeminiTierInfo(psd, cached.parsedGraphqlDetectedTier);
    const quotas = buildUsageQuotas(cached.parsedGraphql, localTokenStats);
    return {
      plan: tierInfo.planTitle || "Gemini Web",
      detectedTier: cached.parsedGraphqlDetectedTier,
      tierMode: tierInfo.mode,
      effectiveTier: tierInfo.effectiveTier,
      downgradeWarning: tierInfo.downgradeWarning,
      sessionExpired: false,
      quotas,
    };
  }

  if (!force && inFlightRequests.has(connId)) {
    return inFlightRequests.get(connId);
  }

  const fetchPromise = (async () => {
    const state = getOrCreateAccountState(connId, normalizedCookie);
    const authUser = psd?.authUser ?? null;
    const prefix = accountPrefix(authUser);

    let rotatedOnce = false;
    let profileRefreshedOnce = false;

    const tryRecoverSessionCookies = async () => {
      if (!rotatedOnce) {
        rotatedOnce = true;
        const rotated = await rotateAccountCookies(state, {
          force: true,
          proxyOptions,
          onCookieRotated,
        }).catch(() => null);
        if (rotated) return true;
      }
      if (!profileRefreshedOnce && typeof onProfileCookieRefresh === "function") {
        profileRefreshedOnce = true;
        const refreshedHeader = await onProfileCookieRefresh(psd?.profile || "default").catch(
          () => null
        );
        if (refreshedHeader) {
          const nextMap = parseGeminiCookieMap(refreshedHeader);
          if (nextMap.get("__Secure-1PSID")) {
            state.cookieMap = nextMap;
            const serialized = serializeCookieMap(state.cookieMap);
            if (typeof onCookieRotated === "function") {
              await onCookieRotated(serialized).catch(() => {});
            }
            return true;
          }
        }
      }
      return false;
    };

    let rawGraphql = null;
    let m9l3o = null;
    let gruApd = null;
    let bootstrapChecked = false;
    let isViewerLoggedIn = false;

    // Step 1 (Fast-Path): Try direct Boq `executeQuery` without downloading 921 KB `/usage` HTML
    try {
      rawGraphql = await executeUsageGraphqlQuery({
        state,
        prefix,
        authUser,
        proxyOptions,
      });
    } catch (fastErr) {
      if (fastErr?.status === 401 || fastErr?.status === 403) {
        const recovered = await tryRecoverSessionCookies();
        if (!recovered) {
          return buildExpiredSessionResult(initialTierInfo, localTokenStats);
        }
        try {
          rawGraphql = await executeUsageGraphqlQuery({
            state,
            prefix,
            authUser,
            proxyOptions,
          });
        } catch {
          return buildExpiredSessionResult(initialTierInfo, localTokenStats);
        }
      } else {
        // Fallback: bootstrap `/usage` HTML in case `M9l3o` Oxygen transport is required
        const bootstrap = await fetchUsagePageBootstrap(state, prefix, proxyOptions);
        bootstrapChecked = true;
        isViewerLoggedIn = bootstrap.isViewerLoggedIn;
        if (!isViewerLoggedIn) {
          const recovered = await tryRecoverSessionCookies();
          if (recovered) {
            const retryBoot = await fetchUsagePageBootstrap(state, prefix, proxyOptions);
            isViewerLoggedIn = retryBoot.isViewerLoggedIn;
            m9l3o = M9L3O_PATTERN.exec(retryBoot.html || "")?.[1] || null;
            gruApd = GRUAPD_PATTERN.exec(retryBoot.html || "")?.[1] || null;
          }
        } else {
          m9l3o = M9L3O_PATTERN.exec(bootstrap.html || "")?.[1] || null;
          gruApd = GRUAPD_PATTERN.exec(bootstrap.html || "")?.[1] || null;
        }

        if (!isViewerLoggedIn) {
          return buildExpiredSessionResult(initialTierInfo, localTokenStats);
        }

        rawGraphql = await executeUsageGraphqlQuery({
          state,
          prefix,
          authUser,
          oxygenUrl: m9l3o,
          gruApd,
          proxyOptions,
        });
      }
    }

    let parsedGraphql = parseGeminiUsageGraphqlResponse(rawGraphql);

    // Step 2: If GraphQL returned UNAUTHENTICATED (1016), recover via RotateCookies / headless profile refresh
    while (parsedGraphql.isUnauthenticated && (!rotatedOnce || (!profileRefreshedOnce && typeof onProfileCookieRefresh === "function"))) {
      const recovered = await tryRecoverSessionCookies();
      if (!recovered) break;
      try {
        rawGraphql = await executeUsageGraphqlQuery({
          state,
          prefix,
          authUser,
          oxygenUrl: m9l3o,
          gruApd,
          proxyOptions,
        });
        parsedGraphql = parseGeminiUsageGraphqlResponse(rawGraphql);
      } catch {
        break;
      }
    }

    if (
      parsedGraphql.isUnauthenticated &&
      !parsedGraphql.subscriptionTier &&
      parsedGraphql.pools.length === 0
    ) {
      return buildExpiredSessionResult(initialTierInfo, localTokenStats);
    }

    // Step 3: If we got a subscriptionTier or pools directly, the viewer is authenticated (Fast-Path complete!).
    // Otherwise (e.g. PERMISSION_DENIED code 7 on Free tier), verify via `/usage` bootstrap that the user is truly signed in
    // rather than an anonymous guest page.
    if (Boolean(parsedGraphql.subscriptionTier) || parsedGraphql.pools.length > 0) {
      isViewerLoggedIn = true;
    } else if (!bootstrapChecked) {
      let bootstrap = await fetchUsagePageBootstrap(state, prefix, proxyOptions);
      bootstrapChecked = true;
      isViewerLoggedIn = bootstrap.isViewerLoggedIn;
      if (!isViewerLoggedIn) {
        const recovered = await tryRecoverSessionCookies();
        if (recovered) {
          bootstrap = await fetchUsagePageBootstrap(state, prefix, proxyOptions);
          isViewerLoggedIn = bootstrap.isViewerLoggedIn;
          if (isViewerLoggedIn) {
            try {
              rawGraphql = await executeUsageGraphqlQuery({
                state,
                prefix,
                authUser,
                proxyOptions,
              });
              parsedGraphql = parseGeminiUsageGraphqlResponse(rawGraphql);
            } catch {
              // keep previous parsedGraphql
            }
          }
        }
      }
      if (!isViewerLoggedIn) {
        return buildExpiredSessionResult(initialTierInfo, localTokenStats);
      }
    }

    const detectedTier = mapGoogleSubscriptionTier({
      subscriptionTier: parsedGraphql.subscriptionTier,
      featureGates:
        isViewerLoggedIn && !parsedGraphql.isUnauthenticated
          ? parsedGraphql.featureGates
          : null,
      accountStatus: state.accountStatus,
    });
    const tierInfo = resolveGeminiTierInfo(psd, detectedTier);
    const quotas = buildUsageQuotas(parsedGraphql, localTokenStats);

    usageCache.set(connId, {
      expiresAt: Date.now() + CACHE_TTL_MS,
      cookieFingerprint: computeCookieFingerprint(state.cookieMap),
      parsedGraphql,
      parsedGraphqlDetectedTier: detectedTier,
    });

    return {
      plan: tierInfo.planTitle || "Gemini Web",
      detectedTier,
      tierMode: tierInfo.mode,
      effectiveTier: tierInfo.effectiveTier,
      downgradeWarning: tierInfo.downgradeWarning,
      sessionExpired: false,
      quotas,
    };
  })().finally(() => {
    inFlightRequests.delete(connId);
  });

  inFlightRequests.set(connId, fetchPromise);
  return fetchPromise;
}
