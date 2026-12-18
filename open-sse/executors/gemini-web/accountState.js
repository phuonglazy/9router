// Per-account runtime state for Gemini Web:
// - App bootstrap metadata (`GET https://gemini.google.com/app`)
// - Account model registry (`POST /_/BardChatUi/data/batchexecute?rpcids=otAQ7b`)
// - Background / periodic `__Secure-1PSIDTS` cookie rotation (`RotateCookies`)
//
// Strictly isolated by `connectionId` (or SHA-256 hash of `__Secure-1PSID` when
// called from a stateless validation/probe path) so multi-account Round-Robin
// never mixes tokens, emails, or model registries across Google accounts.

import crypto from "node:crypto";
import {
  extractGeminiPsid,
  normalizeGeminiValidationCookie,
  parseGeminiCookieMap,
  serializeCookieMap,
} from "../../utils/geminiCookies.js";
import { geminiWebFetch } from "./httpClient.js";
import {
  ACCOUNT_STATUS_AUTO_ONLY,
  accountModelFamily,
  APP_PAGE_HEADERS,
  DEFAULT_THINKING_LEVEL,
  DEFAULT_UPLOAD_PUSH_ID,
  GEMINI_BASE_URL,
  getModelFamily,
  makeSapisidHash,
  MODEL_ALIASES,
  MODEL_HEADER_KEY,
  parseAccountModels,
  parseGeminiAppPage,
  PUBLIC_MODEL_PREFIX,
   publicModelName,
  REQUEST_BL_PARAM,
  ROTATE_COOKIES_URL,
  splitPublicModel,
  STATIC_MODELS,
  THINKING_LEVELS,
  THINKING_SUFFIX_LEVELS,
} from "./protocol.js";

export const METADATA_CACHE_TTL_MS = 60 * 60 * 1000; // 60 minutes
export const MODEL_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const COOKIE_ROTATE_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const MAX_ACCOUNT_STATES = 200;

// accountKey -> AccountState
const accountStates = new Map();

export function getAccountStateByConnectionId(connectionId) {
  if (!connectionId || typeof connectionId !== "string" || !connectionId.trim()) {
    return null;
  }
  return accountStates.get(`conn:${connectionId.trim()}`) || null;
}

export function resolveAccountKey(connectionId, cookieStr = "") {
  if (connectionId && typeof connectionId === "string" && connectionId.trim()) {
    return `conn:${connectionId.trim()}`;
  }
  const psid = extractGeminiPsid(cookieStr);
  if (psid) {
    const hash = crypto.createHash("sha256").update(psid).digest("hex").slice(0, 24);
    return `psid:${hash}`;
  }
  return "anon:default";
}

function computeCookieFingerprint(cookieMap) {
  const psid = cookieMap.get("__Secure-1PSID") || "";
  const sapisid = cookieMap.get("SAPISID") || cookieMap.get("__Secure-1PAPISID") || "";
  return crypto.createHash("sha256").update(`${psid}|${sapisid}`).digest("hex").slice(0, 24);
}

export function getOrCreateAccountState(connectionId, cookieStr = "") {
  const key = resolveAccountKey(connectionId, cookieStr);
  const incomingMap = parseGeminiCookieMap(cookieStr);
  const incomingFp = computeCookieFingerprint(incomingMap);

  let state = accountStates.get(key);
  if (state) {
    // Move to end for LRU
    accountStates.delete(key);
    accountStates.set(key, state);
    // If the underlying Google account (__Secure-1PSID / SAPISID) changed on this connectionId,
    // reset cached bootstrap metadata & model registry.
    if (incomingMap.size > 0 && state.cookieFingerprint && state.cookieFingerprint !== incomingFp) {
      state.cookieMap = incomingMap;
      state.cookieFingerprint = incomingFp;
      state.snlm0e = null;
      state.sid = null;
      state.serverToken = null;
      state.apiKey = null;
      state.email = null;
      state.bl = REQUEST_BL_PARAM;
      state.pushId = DEFAULT_UPLOAD_PUSH_ID;
      state.metadataFetchedAt = 0;
      state.accountStatus = null;
      state.accountModels = {};
      state.modelsFetchedAt = 0;
      state.modeOverrides?.clear();
      state.rotatedCookies = new Map();
      state.rotatedSidts = null;
      state.lastRotatedAt = Date.now();
      state.consecutiveDeltaTimeouts = 0;
      state.deltaCooldownUntil = 0;
    } else if (incomingMap.size > 0) {
      // Merge incoming cookies while preserving all freshly rotated cookies in memory
      const rotatedCookies = state.rotatedCookies;
      const rotatedSidts = state.rotatedSidts;
      state.cookieMap = incomingMap;
      if (rotatedCookies instanceof Map) {
        for (const [cName, cVal] of rotatedCookies.entries()) {
          if (cVal) {
            state.cookieMap.set(cName, cVal);
          }
        }
      }
      if (rotatedSidts) {
        state.cookieMap.set("__Secure-1PSIDTS", rotatedSidts);
      }
      state.cookieFingerprint = incomingFp;
    }
    return state;
  }

  if (accountStates.size >= MAX_ACCOUNT_STATES) {
    const oldestKey = accountStates.keys().next().value;
    accountStates.delete(oldestKey);
  }

  state = {
    key,
    connectionId: connectionId || null,
    cookieMap: incomingMap,
    cookieFingerprint: incomingFp,
    rotatedSidts: null,
    rotatedCookies: new Map(),
    activeTurns: 0,
    snlm0e: null,
    sid: null,
    serverToken: null,
    apiKey: null,
    email: null,
    bl: REQUEST_BL_PARAM,
    pushId: DEFAULT_UPLOAD_PUSH_ID,
    metadataFetchedAt: 0,
    accountStatus: null,
    accountModels: {},
    modelsFetchedAt: 0,
    modeOverrides: new Map(),
    consecutiveDeltaTimeouts: 0,
    deltaCooldownUntil: 0,
    // Initialize lastRotatedAt to now so we don't immediately rotate before the first turn
    // (rotating right away invalidates the freshly fetched XSRF/server token).
    lastRotatedAt: Date.now(),
    rotateInFlight: null,
  };
  accountStates.set(key, state);
  return state;
}

export function beginAccountTurn(state) {
  if (!state || typeof state !== "object") return () => {};
  state.activeTurns = (state.activeTurns || 0) + 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    state.activeTurns = Math.max(0, (state.activeTurns || 1) - 1);
  };
}

export function isAccountTurnActive(connectionId) {
  const cleanConnId = typeof connectionId === "string" ? connectionId.trim() : "";
  if (!cleanConnId) return false;
  for (const state of accountStates.values()) {
    if (state?.connectionId === cleanConnId && (state?.activeTurns || 0) > 0) {
      return true;
    }
  }
  return false;
}

export function invalidateAccountMetadata(connectionId, cookieStr = "") {
  const key = resolveAccountKey(connectionId, cookieStr);
  const state = accountStates.get(key);
  if (!state) return;
  state.snlm0e = null;
  state.sid = null;
  state.serverToken = null;
  state.apiKey = null;
  state.metadataFetchedAt = 0;
  state.modelsFetchedAt = 0;
}

export const DELTA_COOLDOWN_MS = 10 * 60 * 1000;
export const DELTA_TIMEOUT_THRESHOLD = 2;

export function isDeltaCooldownActive(state, now = Date.now()) {
  if (!state || typeof state !== "object") return false;
  return Number(state.deltaCooldownUntil || 0) > now;
}

export function recordDeltaTimeout(
  state,
  now = Date.now(),
  { threshold = DELTA_TIMEOUT_THRESHOLD, cooldownMs = DELTA_COOLDOWN_MS } = {}
) {
  if (!state || typeof state !== "object") {
    return { consecutiveDeltaTimeouts: 0, deltaCooldownUntil: 0, cooldownActivated: false };
  }
  state.consecutiveDeltaTimeouts = (Number(state.consecutiveDeltaTimeouts) || 0) + 1;
  if (state.consecutiveDeltaTimeouts >= threshold) {
    state.deltaCooldownUntil = now + cooldownMs;
  }
  return {
    consecutiveDeltaTimeouts: state.consecutiveDeltaTimeouts,
    deltaCooldownUntil: Number(state.deltaCooldownUntil || 0),
    cooldownActivated: Number(state.deltaCooldownUntil || 0) > now,
  };
}

export function recordDeltaSuccess(state) {
  if (!state || typeof state !== "object") return;
  state.consecutiveDeltaTimeouts = 0;
  state.deltaCooldownUntil = 0;
}

export function resetAccountStatesForTests() {
  accountStates.clear();
}

function accountPrefix(authUser) {
  if (authUser === null || authUser === undefined || authUser === "" || authUser === 0 || authUser === "0") {
    return "";
  }
  return `/u/${encodeURIComponent(String(authUser))}`;
}

/**
 * Fetch and parse `https://gemini.google.com/app` for a specific account state.
 */
export async function fetchAccountMetadata(
  state,
  { proxyOptions = null, authUser = null, signal = undefined } = {}
) {
  const prefix = accountPrefix(authUser);
  const cookieHeader = serializeCookieMap(state.cookieMap);
  const headers = {
    ...APP_PAGE_HEADERS,
    ...(cookieHeader ? { cookie: cookieHeader } : {}),
  };

  const response = await geminiWebFetch(
    `${GEMINI_BASE_URL}${prefix}/app`,
    { method: "GET", headers, signal },
    proxyOptions
  );

  if (response.status === 401 || response.status === 403) {
    const err = new Error("Gemini rejected the session cookies (HTTP " + response.status + ")");
    err.status = 401;
    throw err;
  }
  if (!response.ok) {
    const err = new Error(`Gemini /app bootstrap returned HTTP ${response.status}`);
    err.status = response.status;
    throw err;
  }

  const html = await response.text();
  const parsed = parseGeminiAppPage(html);

  if (state.cookieMap.size > 0 && !parsed.signedIn) {
    const err = new Error(
      "Gemini served the signed-out page for these cookies; check that __Secure-1PSID is fresh and valid"
    );
    err.status = 401;
    throw err;
  }

  state.snlm0e = parsed.snlm0e;
  state.email = parsed.email;
  state.sid = parsed.sid;
  state.serverToken = parsed.serverToken;
  state.apiKey = parsed.apiKey;
  state.bl = parsed.bl || REQUEST_BL_PARAM;
  await applyResponseSetCookies(state, response.headers).catch(() => false);
  state.pushId = parsed.pushId || DEFAULT_UPLOAD_PUSH_ID;
  state.metadataFetchedAt = Date.now();

  return parsed;
}

/**
 * Shared `/_/BardChatUi/data/batchexecute` RPC caller with `snlm0e` bootstrap & 401/403 refresh.
 */
export async function callGeminiBatchExecute(
  state,
  {
    rpcid,
    payload = [],
    authUser = null,
    proxyOptions = null,
    signal = undefined,
    requireToken = true,
    retryOnAuthError = true,
  } = {}
) {
  if (requireToken && !state?.snlm0e && state?.cookieMap?.size > 0) {
    await fetchAccountMetadata(state, { proxyOptions, authUser, signal });
  }

  const prefix = accountPrefix(authUser);
  const sendOnce = async () => {
    const reqId = Math.floor(100000 + Math.random() * 900000);
    const params = new URLSearchParams({
      rpcids: rpcid,
      hl: "en",
      _reqid: String(reqId),
      rt: "c",
      "source-path": prefix ? `${prefix}/app` : "/app",
      bl: state.bl || REQUEST_BL_PARAM,
    });
    if (state.sid) {
      params.set("f.sid", state.sid);
    }

    const cookieHeader = serializeCookieMap(state.cookieMap);
    const headers = {
      "content-type": "application/x-www-form-urlencoded;charset=utf-8",
      origin: GEMINI_BASE_URL,
      referer: `${GEMINI_BASE_URL}${prefix}/app`,
      "user-agent": APP_PAGE_HEADERS["user-agent"],
      [MODEL_HEADER_KEY]: "[1,null,null,null,null,null,null,null,[4]]",
      "x-goog-ext-73010989-jspb": "[0]",
      "x-same-domain": "1",
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
    };
    if (prefix) {
      headers["x-goog-authuser"] = String(authUser);
    }
    const authorization = makeSapisidHash(state.cookieMap);
    if (authorization) {
      headers.authorization = authorization;
    }

    const reqPayload = typeof payload === "string" ? payload : JSON.stringify(payload);
    const bodyParams = new URLSearchParams({
      "f.req": JSON.stringify([[[rpcid, reqPayload, null, "generic"]]]),
    });
    if (state.snlm0e) {
      bodyParams.set("at", state.snlm0e);
    }

    const url = `${GEMINI_BASE_URL}${prefix}/_/BardChatUi/data/batchexecute?${params.toString()}`;
    const response = await geminiWebFetch(
      url,
      {
        method: "POST",
        headers,
        body: bodyParams.toString(),
        signal,
      },
      proxyOptions
    );
    const text = await response.text();
    await applyResponseSetCookies(state, response.headers).catch(() => {});
    return {
      ok: response.ok,
      status: response.status,
      text,
    };
  };

  let result = await sendOnce();
  if (
    !result.ok &&
    (result.status === 401 || result.status === 403) &&
    retryOnAuthError &&
    state?.cookieMap?.size > 0
  ) {
    await fetchAccountMetadata(state, { proxyOptions, authUser, signal });
    result = await sendOnce();
  }
  return result;
}

/**
 * Fetch and parse `otAQ7b` account models for a specific account state.
 */
export async function fetchAccountModels(
  state,
  { proxyOptions = null, authUser = null, signal = undefined } = {}
) {
  const result = await callGeminiBatchExecute(state, {
    rpcid: "otAQ7b",
    payload: [],
    authUser,
    proxyOptions,
    signal,
    requireToken: false,
    retryOnAuthError: false,
  });

  if (!result.ok) {
    const err = new Error(`Gemini otAQ7b model discovery returned HTTP ${result.status}`);
    err.status = result.status;
    throw err;
  }

  const { status, models } = parseAccountModels(result.text);
  state.accountStatus = status;
  state.accountModels = models;
  state.modelsFetchedAt = Date.now();
  state.modeOverrides?.clear();
  return { status, models };
}

const VALID_CONVERSATION_CID_RE = /^c_[a-z0-9_-]+$/i;

/**
 * Delete a conversation thread on gemini.google.com via `GzXR5e` batchexecute RPC.
 */
export async function deleteGeminiConversation(
  state,
  cid,
  { authUser = null, proxyOptions = null, signal = undefined } = {}
) {
  const cleanCid = typeof cid === "string" ? cid.trim() : "";
  if (!VALID_CONVERSATION_CID_RE.test(cleanCid)) {
    return { ok: true, skipped: true, cid: cleanCid };
  }

  const result = await callGeminiBatchExecute(state, {
    rpcid: "GzXR5e",
    payload: [cleanCid],
    authUser,
    proxyOptions,
    signal,
    requireToken: true,
    retryOnAuthError: true,
  });

  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      cid: cleanCid,
      error: `Gemini GzXR5e delete returned HTTP ${result.status}`,
    };
  }
  return {
    ok: true,
    status: result.status,
    cid: cleanCid,
  };
}

/**
 * List recent conversation threads on gemini.google.com via `MaZiqc` batchexecute RPC.
 */
export async function listGeminiConversations(
  state,
  { limit = 20, authUser = null, proxyOptions = null, signal = undefined } = {}
) {
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 20;
  const result = await callGeminiBatchExecute(state, {
    rpcid: "MaZiqc",
    payload: [safeLimit],
    authUser,
    proxyOptions,
    signal,
    requireToken: true,
    retryOnAuthError: true,
  });

  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      conversations: [],
      error: `Gemini MaZiqc list returned HTTP ${result.status}`,
    };
  }

  const seen = new Map();
  const body = String(result.text || "").replace(/^\)\]\}'\s*/, "");
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("[")) continue;
    try {
      const outer = JSON.parse(trimmed);
      const frames = Array.isArray(outer) ? outer : [];
      for (const frame of frames) {
        if (Array.isArray(frame) && frame[0] === "wrb.fr" && frame[1] === "MaZiqc" && typeof frame[2] === "string") {
          const inner = JSON.parse(frame[2]);
          const stack = Array.isArray(inner) ? [inner] : [];
          while (stack.length > 0) {
            const node = stack.pop();
            if (!Array.isArray(node)) continue;
            if (typeof node[0] === "string" && VALID_CONVERSATION_CID_RE.test(node[0])) {
              if (!seen.has(node[0])) {
                seen.set(node[0], {
                  cid: node[0],
                  title: typeof node[1] === "string" ? node[1] : null,
                });
              }
              continue;
            }
            for (const child of node) {
              if (Array.isArray(child)) stack.push(child);
            }
          }
        }
      }
    } catch {
      /* ignore non-JSON frame lines */
    }
  }

  return {
    ok: true,
    status: result.status,
    conversations: Array.from(seen.values()),
  };
}

const ROTATED_SESSION_COOKIE_NAMES = [
  "__Secure-1PSIDTS",
  "__Secure-3PSIDTS",
  "__Secure-1PSIDRTS",
  "__Secure-3PSIDRTS",
  "SIDCC",
  "__Secure-1PSIDCC",
  "__Secure-3PSIDCC",
];

const ROTATED_COOKIE_CANONICAL_MAP = new Map(
  ROTATED_SESSION_COOKIE_NAMES.map((name) => [name.toLowerCase(), name])
);

const ROTATED_COOKIE_PATTERN = new RegExp(
  `(?:^|,\\s*)(${ROTATED_SESSION_COOKIE_NAMES.map((n) => n.replace(/[-]/g, "\\-")).join("|")})=([^;\\s,]+)`,
  "gi"
);

export function extractRotatedSessionCookies(headers) {
  const found = {};
  if (!headers) return found;
  const setCookieList =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : headers.get?.("set-cookie")
        ? [headers.get("set-cookie")]
        : [];
  for (const headerLine of setCookieList) {
    const line = String(headerLine || "");
    ROTATED_COOKIE_PATTERN.lastIndex = 0;
    let match;
    while ((match = ROTATED_COOKIE_PATTERN.exec(line)) !== null) {
      const canonical = ROTATED_COOKIE_CANONICAL_MAP.get(match[1].toLowerCase()) || match[1];
      const val = match[2]?.trim();
      if (val) {
        found[canonical] = val;
      }
    }
  }
  return found;
}

export async function applyResponseSetCookies(
  state,
  headers,
  { onCookieRotated = state?.onCookieRotated || null, invalidateMetadata = false } = {}
) {
  if (!state?.cookieMap || !headers) return null;
  const updates = extractRotatedSessionCookies(headers);
  const entries = Object.entries(updates);
  if (entries.length === 0) return null;

  if (!(state.rotatedCookies instanceof Map)) {
    state.rotatedCookies = new Map();
  }

  let changed = false;
  let psidtsChanged = false;
  for (const [name, value] of entries) {
    const prev = state.cookieMap.get(name);
    if (prev !== value) {
      state.cookieMap.set(name, value);
      changed = true;
      if (name === "__Secure-1PSIDTS" || name === "__Secure-3PSIDTS") {
        psidtsChanged = true;
      }
    }
    state.rotatedCookies.set(name, value);
  }
  if (!changed) return null;

  if (updates["__Secure-1PSIDTS"]) {
    state.rotatedSidts = updates["__Secure-1PSIDTS"];
  }
  // Routine SIDCC / *PSIDCC rotations must NOT wipe /app metadata, otAQ7b models,
  // or learned modeOverrides on every turn; only *PSIDTS change invalidates tokens.
  if (psidtsChanged || invalidateMetadata) {
    state.metadataFetchedAt = 0;
    state.modelsFetchedAt = 0;
  }

  if (typeof onCookieRotated === "function") {
    const updatedHeader = serializeCookieMap(state.cookieMap);
    try {
      await onCookieRotated(updatedHeader);
    } catch {
      /* fail-open on DB persistence */
    }
  }

  return (
    updates["__Secure-1PSIDTS"] ||
    updates["__Secure-1PSIDCC"] ||
    updates.SIDCC ||
    entries[0][1]
  );
}

/**
 * Rotate session cookies (`__Secure-1PSIDTS` / `SIDCC` / `*PSIDCC`) for a specific account
 * via `accounts.google.com/RotateCookies`. Throttled to once every 15 minutes unless `force = true`.
 */
export async function rotateAccountCookies(
  state,
  {
    proxyOptions = null,
    force = false,
    onCookieRotated = null,
    signal = undefined,
  } = {}
) {
  if (!state?.cookieMap?.get("__Secure-1PSID")) return null;
  const now = Date.now();
  if (!force && now - state.lastRotatedAt < COOKIE_ROTATE_INTERVAL_MS) {
    return null;
  }
  if (state.rotateInFlight) {
    return state.rotateInFlight;
  }

  const runRotate = async () => {
    state.lastRotatedAt = Date.now();
    const cookieHeader = serializeCookieMap(state.cookieMap);
    const response = await geminiWebFetch(
      ROTATE_COOKIES_URL,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: GEMINI_BASE_URL,
          referer: `${GEMINI_BASE_URL}/`,
          "user-agent": APP_PAGE_HEADERS["user-agent"],
          cookie: cookieHeader,
        },
        body: '[000,"-0000000000000000000"]',
        signal,
      },
      proxyOptions
    );

    if (response.status === 401 || response.status === 403) {
      const err = new Error("Google RotateCookies rejected the session cookies");
      err.status = 401;
      throw err;
    }
    if (!response.ok) return null;

    return applyResponseSetCookies(state, response.headers, { onCookieRotated });
  };

  state.rotateInFlight = runRotate().finally(() => {
    state.rotateInFlight = null;
  });

  return state.rotateInFlight;
}

/**
 * Ensure `/app` metadata and `otAQ7b` model registry are warm for this account.
 * Also schedules non-blocking background cookie rotation when the 15-minute interval has elapsed.
 */
export async function ensureAccountReady({
  connectionId,
  cookieStr,
  proxyOptions = null,
  authUser = null,
  forceRefresh = false,
  onCookieRotated = null,
  onProfileCookieRefresh = null,
  signal = undefined,
} = {}) {
  const state = getOrCreateAccountState(connectionId, cookieStr);
  if (typeof onCookieRotated === "function") {
    state.onCookieRotated = onCookieRotated;
  }
  if (proxyOptions !== undefined) {
    state.lastProxyOptions = proxyOptions || null;
  }
  const now = Date.now();

  if (now - state.lastRotatedAt >= COOKIE_ROTATE_INTERVAL_MS && !state.rotateInFlight) {
    if ((state.activeTurns || 0) === 0) {
      // Wait briefly (bounded at 5s, fail-open) when idle so /app metadata matches rotated cookies
      // without blocking indefinitely or invalidating cookies mid-stream during concurrent turns.
      await Promise.race([
        rotateAccountCookies(state, { proxyOptions, onCookieRotated, signal }).catch(() => null),
        new Promise((resolve) => {
          const t = setTimeout(resolve, 5000);
          t.unref?.();
        }),
      ]);
    }
  }

  const applyRefreshedProfileCookies = async () => {
    if (typeof onProfileCookieRefresh !== "function") return false;
    const refreshed = await onProfileCookieRefresh().catch(() => null);
    if (!refreshed) return false;
    const nextMap = parseGeminiCookieMap(refreshed);
    if (!nextMap.get("__Secure-1PSID")) return false;
    state.cookieMap = nextMap;
    const serialized = serializeCookieMap(state.cookieMap);
    if (typeof onCookieRotated === "function") {
      await onCookieRotated(serialized).catch(() => {});
    }
    return true;
  };

  const metadataExpired =
    forceRefresh ||
    !state.metadataFetchedAt ||
    now - state.metadataFetchedAt >= METADATA_CACHE_TTL_MS ||
    !(state.serverToken || state.snlm0e) ||
    !state.apiKey;

  if (metadataExpired) {
    try {
      let parsed = await fetchAccountMetadata(state, { proxyOptions, authUser, signal });
      // If `/app` returned HTTP 200 with a Guest page (`PI9WOb` present so `signedIn` is true,
      // but `isAuthenticated` is false), recover via RotateCookies / headless profile refresh.
      if (!parsed?.isAuthenticated && typeof onProfileCookieRefresh === "function") {
        const rotated = await rotateAccountCookies(state, {
          force: true,
          proxyOptions,
          onCookieRotated,
          signal,
        }).catch(() => null);
        if (rotated) {
          parsed = await fetchAccountMetadata(state, { proxyOptions, authUser, signal });
        }
        if (!parsed?.isAuthenticated) {
          const recoveredFromProfile = await applyRefreshedProfileCookies();
          if (recoveredFromProfile) {
            await fetchAccountMetadata(state, { proxyOptions, authUser, signal });
          }
        }
      }
    } catch (metaErr) {
      if (metaErr?.status === 401 && typeof onProfileCookieRefresh === "function") {
        const recoveredFromProfile = await applyRefreshedProfileCookies();
        if (recoveredFromProfile) {
          await fetchAccountMetadata(state, { proxyOptions, authUser, signal });
        } else {
          throw metaErr;
        }
      } else {
        throw metaErr;
      }
    }
  }

  const modelsExpired =
    forceRefresh ||
    !state.modelsFetchedAt ||
    now - state.modelsFetchedAt >= MODEL_CACHE_TTL_MS;

  if (modelsExpired) {
    try {
      await fetchAccountModels(state, { proxyOptions, authUser, signal });
      if (
        state.accountStatus === ACCOUNT_STATUS_AUTO_ONLY &&
        state.cookieMap.get("__Secure-1PSID")
      ) {
        const rotated = await rotateAccountCookies(state, {
          force: true,
          proxyOptions,
          onCookieRotated,
          signal,
        }).catch(() => null);
        if (rotated) {
          await fetchAccountMetadata(state, { proxyOptions, authUser, signal }).catch(() => {});
          await fetchAccountModels(state, { proxyOptions, authUser, signal }).catch(() => {});
        }
        if (
          state.accountStatus === ACCOUNT_STATUS_AUTO_ONLY &&
          typeof onProfileCookieRefresh === "function"
        ) {
          const recoveredFromProfile = await applyRefreshedProfileCookies();
          if (recoveredFromProfile) {
            await fetchAccountMetadata(state, { proxyOptions, authUser, signal }).catch(() => {});
            await fetchAccountModels(state, { proxyOptions, authUser, signal }).catch(() => {});
          }
        }
      }
    } catch {
      // Non-fatal: chat can still proceed using static model modes if otAQ7b fails transiently
      state.modelsFetchedAt = Date.now();
    }
  }

  return state;
}

/**
 * Probe a Gemini Web cookie credential for `webIdentity.js`, `/api/providers/validate`,
 * and `/api/providers/[id]/test`.
 */
export async function probeGeminiWebSession(
  credential,
  {
    proxyOptions = null,
    connectionId = null,
    onCookieRotated = null,
    onProfileCookieRefresh = null,
  } = {}
) {
  const normalized = normalizeGeminiValidationCookie(String(credential || ""));
  if (!normalized) {
    return { ok: false, status: "invalid", email: "", error: "Missing __Secure-1PSID cookie" };
  }

  const state = getOrCreateAccountState(connectionId, normalized);
  const fetchAppPage = async () =>
    geminiWebFetch(
      `${GEMINI_BASE_URL}/app`,
      {
        method: "GET",
        headers: {
          ...APP_PAGE_HEADERS,
          cookie: serializeCookieMap(state.cookieMap),
        },
        signal: AbortSignal.timeout(10000),
      },
      proxyOptions
    );

  const tryRecoverSession = async () => {
    const rotated = await rotateAccountCookies(state, {
      force: true,
      proxyOptions,
      onCookieRotated,
    }).catch(() => null);
    if (rotated) return true;
    if (typeof onProfileCookieRefresh === "function") {
      const refreshedHeader = await onProfileCookieRefresh().catch(() => null);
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

  try {
    let response = await fetchAppPage();

    if (!response || !response.status) {
      return { ok: false, status: "unknown", email: "", error: "Network error reaching gemini.google.com" };
    }
    if (response.status === 401 || response.status === 403) {
      const recovered = await tryRecoverSession();
      if (recovered) {
        response = await fetchAppPage();
      }
      if (!response || response.status === 401 || response.status === 403) {
        return {
          ok: false,
          status: "invalid",
          email: "",
          error: "__Secure-1PSID cookie is invalid or expired",
        };
      }
    }
    if (!response.ok) {
      return { ok: false, status: "unknown", email: "", error: `Gemini returned HTTP ${response.status}` };
    }

    let html = await response.text();
    let parsed = parseGeminiAppPage(html);
    if (!parsed.isAuthenticated) {
      const recovered = await tryRecoverSession();
      if (recovered) {
        const retryRes = await fetchAppPage();
        if (retryRes?.ok) {
          html = await retryRes.text();
          parsed = parseGeminiAppPage(html);
        }
      }
    }

    if (!parsed.isAuthenticated) {
      return {
        ok: false,
        status: "invalid",
        email: "",
        error: "Gemini session expired — please Login via Browser again",
      };
    }

    state.snlm0e = parsed.snlm0e;
    state.email = parsed.email;
    state.sid = parsed.sid;
    state.serverToken = parsed.serverToken;
    state.apiKey = parsed.apiKey;
    state.bl = parsed.bl || REQUEST_BL_PARAM;
    state.pushId = parsed.pushId || DEFAULT_UPLOAD_PUSH_ID;
    state.metadataFetchedAt = Date.now();

    return { ok: true, status: "valid", email: parsed.email || "" };
  } catch (error) {
    return { ok: false, status: "unknown", email: "", error: error?.message || String(error) };
  }
}

/**
 * Build the per-account model catalog for `GET /api/providers/[id]/models`,
 * matching `Gemini.get_models()` in `gpt4free` plus the static fallback for
 * free `Auto-only` accounts (`status === 1016`).
 */
export async function listAccountModelsForConnection({
  connectionId,
  cookieStr,
  proxyOptions = null,
  authUser = null,
} = {}) {
  const state = await ensureAccountReady({
    connectionId,
    cookieStr,
    proxyOptions,
    authUser,
  });

  const published = new Map();
  const isAutoOnly = state.accountStatus === 1016;

  for (const [modelId, value] of Object.entries(state.accountModels || {})) {
    if (value?.is_auto) continue;
    const family = accountModelFamily(value);
    if (!family) continue;
    const levels = Array.isArray(value.thinking_levels) && value.thinking_levels.length > 0
      ? value.thinking_levels
      : THINKING_LEVELS;
    const byName = Object.fromEntries(
      levels.map((level) => [String(level.label || "").trim().toLowerCase(), level])
    );
    const bare = publicModelName(family);
    const displayBase = value.label || value.display_name || bare;
    published.set(bare, {
      id: bare,
      name: displayBase.startsWith("Gemini") ? displayBase : `Gemini ${displayBase}`,
      account_id: modelId,
      mode: value.mode,
      family,
      default_thinking_level: DEFAULT_THINKING_LEVEL,
      thinking_levels: levels.map((l) => String(l.label || "").toLowerCase()),
    });
    for (const levelKey of THINKING_SUFFIX_LEVELS) {
      const level = byName[levelKey];
      if (!level) continue;
      const suffixName = `${bare}-${levelKey}`;
      published.set(suffixName, {
        id: suffixName,
        name: `${displayBase.startsWith("Gemini") ? displayBase : `Gemini ${displayBase}`} (${level.label})`,
        account_id: modelId,
        mode: value.mode,
        family,
        default_thinking_level: level.label,
        thinking_levels: [levelKey],
      });
    }
  }

  // Always include the standard static catalog (or fallback when free tier only published Auto),
  // filtering out -pro models if the account is explicitly on the free Auto-only tier (1016).
  for (const [name, value] of Object.entries(STATIC_MODELS)) {
    if (published.has(name)) continue;
    if (!(name in MODEL_ALIASES) || MODEL_ALIASES[name] !== name) continue;
    const family = getModelFamily(name, state.accountModels);
    if (isAutoOnly && family === "pro") continue;

    if (name.startsWith(PUBLIC_MODEL_PREFIX)) {
      const [pubFamily, level] = splitPublicModel(name);
      published.set(name, {
        id: name,
        name: value.label || name,
        mode: value.mode,
        family: pubFamily,
        default_thinking_level: level
          ? level.charAt(0).toUpperCase() + level.slice(1)
          : DEFAULT_THINKING_LEVEL,
        thinking_levels: level ? [level] : [...THINKING_SUFFIX_LEVELS],
      });
    } else {
      published.set(name, {
        id: name,
        name: value.label || name,
        mode: value.mode,
        family,
        default_thinking_level: DEFAULT_THINKING_LEVEL,
        thinking_levels: [...THINKING_SUFFIX_LEVELS],
      });
    }
  }

  // Keep backward-compatible alias entry + image entry from registry
  if (!published.has("gemini-3.1-flash-lite")) {
    published.set("gemini-3.1-flash-lite", {
      id: "gemini-3.1-flash-lite",
      name: "Gemini 3.1 Flash-Lite",
      mode: 6,
      family: "flash",
      default_thinking_level: DEFAULT_THINKING_LEVEL,
      thinking_levels: [...THINKING_SUFFIX_LEVELS],
    });
  }
  published.set("gemini-image", {
    id: "gemini-image",
    name: "Gemini Image (web)",
    kind: "image",
    type: "image",
  });

  return {
    accountStatus: state.accountStatus,
    email: state.email,
    models: [...published.values()],
  };
}
