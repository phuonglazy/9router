import { NextResponse } from "next/server";
import { createProviderConnection, deleteProviderConnection, getProviderConnections, updateProviderConnection } from "@/models";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import {
  startWebLogin,
  getWebLoginStatus,
  cancelWebLogin,
  listWebLoginProfiles,
  deleteWebLoginProfile,
} from "open-sse/services/webLogin.js";
import { getWebLoginConfig, listWebLoginProviders } from "open-sse/services/webLoginConfig.js";
import { fetchWebIdentity } from "open-sse/services/webIdentity.js";
import { extractGeminiPsid } from "open-sse/utils/geminiCookies.js";
import { extractMuseSessHash } from "open-sse/executors/muse-web/session.js";
import { getGeminiWebUsage } from "open-sse/services/usage/gemini-web.js";

/**
 * Interactive web login: open a headed browser at the provider's login page,
 * let the user log in by hand, harvest cookies/localStorage, auto-create the
 * connection. The cookie itself never travels back to the client — only a
 * short preview does.
 */

// GET /api/providers/web-login            → supported provider list
// GET /api/providers/web-login?provider=x → session status (saves once on success)
export async function GET(request) {
  const provider = request.nextUrl.searchParams.get("provider");
  if (!provider) {
    return NextResponse.json({ providers: listWebLoginProviders(), profiles: listWebLoginProfiles() });
  }
  const session = getWebLoginStatus(provider);
  if (!session) {
    return NextResponse.json({ error: "No login session for this provider" }, { status: 404 });
  }

  if (session.status === "success" && !session.savedConnectionId) {
    try {
      const config = getWebLoginConfig(provider);
      const identity = await fetchWebIdentity(provider, session.credential);
      // A login that just finished in the browser is authoritative: an
      // "invalid" verdict here means the probe endpoint rejected the request
      // shape, not that the user's session is stale.
      if (identity.status === "invalid") {
        session.status = "error";
        session.error = identity.error || "The captured session was rejected";
        return NextResponse.json({
          provider,
          status: session.status,
          profile: session.profile || null,
          error: session.error,
        });
      }

      const providerName = AI_PROVIDERS[provider]?.name || provider;
      const email = identity.email || "";
      session.accountEmail = email;
      const providerSpecificData = {
        authMethod: "web-login",
        ...(session.profile ? { profile: session.profile } : {}),
        ...(config?.credentialFrom === "localStorageValue" ? { tokenSource: "localStorage" } : {}),
      };

      const allProviderRows = (await getProviderConnections({ provider }))
        .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
      const webLoginRows = allProviderRows.filter((c) => c.providerSpecificData?.authMethod === "web-login");
      const incomingPsid = provider === "gemini-web" ? extractGeminiPsid(session.credential) : "";
      const incomingMuseHash = provider === "muse-web" ? extractMuseSessHash(session.credential) : "";

      // Re-login refreshes the credential in place. Match by account email first;
      // when email is omitted, match by provider session fingerprint (__Secure-1PSID
      // for gemini-web, SHA-256 of hatch_sess for muse-web) so a second account
      // never overwrites the first account's row.
      let existing = null;
      if (email) {
        existing = webLoginRows.find((c) => c.email === email) || allProviderRows.find((c) => c.email === email);
      } else if (incomingPsid) {
        existing = allProviderRows.find((c) => extractGeminiPsid(c.apiKey || "") === incomingPsid) || null;
      } else if (incomingMuseHash) {
        existing = allProviderRows.find((c) => extractMuseSessHash(c.apiKey || "") === incomingMuseHash) || null;
      } else if (webLoginRows.length === 1) {
        existing = webLoginRows[0];
      }

      if (existing) {
        const updatedName = email || existing.name || providerName;
        const updated = await updateProviderConnection(existing.id, {
          apiKey: session.credential,
          name: updatedName,
          email: email || existing.email || null,
          providerSpecificData: { ...existing.providerSpecificData, ...providerSpecificData },
          testStatus: "active",
          lastError: null,
          lastErrorAt: null,
          isActive: true,
        });
        session.savedConnectionId = updated?.id || existing.id;
        // Same account logged in twice used to leave a stale duplicate row.
        for (const duplicate of webLoginRows) {
          if (duplicate.id === existing.id || duplicate.email !== email || !email) continue;
          await deleteProviderConnection(duplicate.id);
        }
      } else {
        const existingNames = new Set(
          allProviderRows.map((c) => String(c.name || "").trim().toLowerCase()).filter(Boolean)
        );
        const baseName = email
          || (session.profile && session.profile !== "default"
            ? `${providerName} (${session.profile})`
            : providerName);
        let name = baseName;
        let suffix = 2;
        while (existingNames.has(name.toLowerCase())) {
          name = `${baseName} #${suffix}`;
          suffix += 1;
        }
        const connection = await createProviderConnection({
          provider,
          authType: "cookie",
          name,
          email: email || null,
          apiKey: session.credential,
          priority: 1,
          providerSpecificData,
          isActive: true,
          // Harvested from a live logged-in session, so the credential is known good.
          testStatus: "active",
          allowOverwrite: false,
        });
        session.savedConnectionId = connection.id;
      }
      if (provider === "gemini-web" && session.savedConnectionId && session.credential) {
        try {
          const detectedUsage = await Promise.race([
            getGeminiWebUsage(
              {
                id: session.savedConnectionId,
                provider: "gemini-web",
                apiKey: session.credential,
                providerSpecificData,
              },
              null,
              { force: true }
            ),
            new Promise((resolve) => setTimeout(() => resolve(null), 6000)),
          ]);
          if (detectedUsage?.detectedTier) {
            await updateProviderConnection(session.savedConnectionId, {
              providerSpecificData: {
                ...(existing?.providerSpecificData || {}),
                ...providerSpecificData,
                detectedGeminiTier: detectedUsage.detectedTier,
                geminiTierUpdatedAt: new Date().toISOString(),
              },
            });
          }
        } catch {
          // Best-effort tier detection; fail-open so web login always succeeds
        }
      }
      session.credential = undefined; // drop the secret once persisted
    } catch (error) {
      session.status = "error";
      session.error = error?.code === "PROVIDER_NAME_CONFLICT"
        ? `A connection named "${error.existingName}" already exists — edit or delete it first`
        : error?.message || "Failed to save connection";
    }
  }

  return NextResponse.json({
    provider,
    status: session.status,
    profile: session.profile || null,
    error: session.error || null,
    connectionId: session.savedConnectionId || null,
    email: session.accountEmail || null,
    credentialPreview: session.credential ? `${session.credential.slice(0, 10)}…` : null,
  });
}

// POST /api/providers/web-login {provider, profile?} → start login window
export async function POST(request) {
  try {
    const body = await request.json();
    const provider = String(body?.provider || "").trim();
    const profile = String(body?.profile || "").trim() || "default";
    if (!getWebLoginConfig(provider)) {
      return NextResponse.json({ error: `Web login not supported for "${provider}"` }, { status: 400 });
    }
    const session = await startWebLogin(provider, profile);
    return NextResponse.json({ provider, profile: session.profile, status: session.status }, { status: 202 });
  } catch (error) {
    return NextResponse.json({ error: error?.message || "Failed to start login" }, { status: 500 });
  }
}

// DELETE /api/providers/web-login?provider=x → cancel a running session
// DELETE /api/providers/web-login?profile=y  → delete a saved browser profile
export async function DELETE(request) {
  const profile = request.nextUrl.searchParams.get("profile");
  const provider = request.nextUrl.searchParams.get("provider");
  if (profile && !provider) {
    try {
      const result = deleteWebLoginProfile(profile);
      return NextResponse.json(result);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      return NextResponse.json(
        { error: error?.message || "Failed to delete browser profile" },
        { status }
      );
    }
  }
  if (!provider) {
    return NextResponse.json({ error: "provider or profile is required" }, { status: 400 });
  }
  return NextResponse.json({ cancelled: cancelWebLogin(provider) });
}
