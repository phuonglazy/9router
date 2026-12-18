// Background & on-demand cleanup worker for Gemini Web conversation history.
//
// Drains `pendingDeletes` from `sessionStore.js` via `GzXR5e` batchexecute RPC
// so single-shot / temporary-fallback / superseded / idle-expired sessions
// don't clutter the user's gemini.google.com sidebar while multi-turn Delta-Sync
// sessions remain untouched.

import {
  deleteGeminiConversation,
  getAccountStateByConnectionId,
  getOrCreateAccountState,
  isAccountTurnActive,
} from "./accountState.js";
import {
  claimPendingDeletes,
  completePendingDelete,
  enqueuePendingDelete,
  failPendingDelete,
  pruneExpiredSessions,
  releasePendingDelete,
} from "./sessionStore.js";

const SWEEP_INTERVAL_MS = 3 * 60 * 1000; // 3 minutes
const DEFAULT_BATCH_LIMIT = 5;
const DEFAULT_INTER_CALL_DELAY_MS = 300;
const MAX_CLEANUP_ATTEMPTS = 3;

let sweepTimer = null;
let isSweepRunning = false;
let defaultAccountResolver = null;

function sleepWithAbort(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function resolveHistoryCleanupSetting(overrideMode = null) {
  if (typeof overrideMode === "string" && overrideMode.trim()) {
    return overrideMode.trim().toLowerCase();
  }
  try {
    const { getSettings } = await import("@/lib/localDb");
    const settings = await getSettings();
    const configured = settings?.providerStrategies?.["gemini-web"]?.historyCleanup;
    if (typeof configured === "string" && configured.trim()) {
      return configured.trim().toLowerCase();
    }
  } catch {
    /* fail-open when DB/settings are unavailable outside Next runtime */
  }
  return "auto";
}

async function tryResolveProxyForConnection(providerSpecificData, fallbackProxyOptions = null) {
  try {
    const { resolveConnectionProxyConfig } = await import("@/lib/network/connectionProxy");
    const resolved = await resolveConnectionProxyConfig(providerSpecificData || {});
    return resolved || fallbackProxyOptions || null;
  } catch {
    return fallbackProxyOptions || null;
  }
}

async function resolveAccountForCleanup(
  handle,
  customResolver = null,
  fallbackProxyOptions = null
) {
  const connectionId = handle?.connectionId || null;
  if (typeof customResolver === "function") {
    const custom = await customResolver(connectionId, handle);
    if (custom?.missing) return { missing: true, state: null, proxyOptions: null, authUser: null };
    if (custom?.state) {
      return {
        missing: false,
        state: custom.state,
        proxyOptions: custom.proxyOptions || fallbackProxyOptions || null,
        authUser: custom.authUser ?? handle?.authUser ?? null,
      };
    }
  }

  const inMemory = getAccountStateByConnectionId(connectionId);
  if (inMemory?.cookieMap?.size > 0) {
    let resolvedProxy = fallbackProxyOptions || inMemory.lastProxyOptions || null;
    if (!resolvedProxy && connectionId) {
      try {
        const { getProviderConnections } = await import("@/lib/localDb");
        const connections = await getProviderConnections({ provider: "gemini-web" });
        const conn = Array.isArray(connections)
          ? connections.find((c) => c?.id === connectionId)
          : null;
        if (conn) {
          resolvedProxy = await tryResolveProxyForConnection(conn.providerSpecificData, null);
        }
      } catch {
        /* fail-open when DB/proxy resolver is unavailable in tests */
      }
    }
    return {
      missing: false,
      state: inMemory,
      proxyOptions: resolvedProxy,
      authUser: handle?.authUser ?? null,
    };
  }

  if (typeof defaultAccountResolver === "function") {
    const fallback = await defaultAccountResolver(connectionId, handle);
    if (fallback?.missing) return { missing: true, state: null, proxyOptions: null, authUser: null };
    if (fallback?.state) {
      return {
        missing: false,
        state: fallback.state,
        proxyOptions: fallback.proxyOptions || fallbackProxyOptions || null,
        authUser: fallback.authUser ?? handle?.authUser ?? null,
      };
    }
  }

  if (!connectionId) {
    return { missing: true, state: null, proxyOptions: null, authUser: null };
  }

  try {
    const { getProviderConnections } = await import("@/lib/localDb");
    const connections = await getProviderConnections({ provider: "gemini-web" });
    const conn = Array.isArray(connections)
      ? connections.find((c) => c?.id === connectionId)
      : null;
    if (!conn || !conn.apiKey) {
      return { missing: true, state: null, proxyOptions: null, authUser: null };
    }
    const state = getOrCreateAccountState(conn.id, conn.apiKey);
    const proxyOptions =
      fallbackProxyOptions ||
      (await tryResolveProxyForConnection(conn.providerSpecificData, null));
    return {
      missing: false,
      state,
      proxyOptions,
      authUser: handle?.authUser ?? conn.providerSpecificData?.authUser ?? null,
    };
  } catch {
    return { missing: false, state: null, proxyOptions: fallbackProxyOptions || null, authUser: null };
  }
}

export async function runCleanupPass({
  limit = DEFAULT_BATCH_LIMIT,
  interCallDelayMs = DEFAULT_INTER_CALL_DELAY_MS,
  resolveAccount = null,
  fallbackProxyOptions = null,
  historyCleanupMode = null,
  prune = true,
  signal = undefined,
} = {}) {
  if (isSweepRunning) {
    return { skipped: true, reason: "already_running", attempted: 0, deleted: 0, failed: 0 };
  }

  isSweepRunning = true;
  let attempted = 0;
  let deleted = 0;
  let failed = 0;
  let deferred = 0;

  try {
    const effectiveMode = await resolveHistoryCleanupSetting(historyCleanupMode);
    if (effectiveMode === "off") {
      return { skipped: true, reason: "history_cleanup_off", attempted: 0, deleted: 0, failed: 0 };
    }

    if (prune !== false) {
      pruneExpiredSessions();
    }

    const batch = claimPendingDeletes(limit);
    if (!batch || batch.length === 0) {
      return { skipped: false, attempted: 0, deleted: 0, failed: 0, deferred: 0 };
    }

    for (let i = 0; i < batch.length; i += 1) {
      if (signal?.aborted) break;

      const item = batch[i];
      if (item?.connectionId && isAccountTurnActive(item.connectionId)) {
        releasePendingDelete(item.cid);
        deferred += 1;
        continue;
      }

      if (i > 0 && interCallDelayMs > 0) {
        await sleepWithAbort(interCallDelayMs, signal);
        if (signal?.aborted) break;
      }

      attempted += 1;

      const resolved = await resolveAccountForCleanup(
        item,
        resolveAccount,
        fallbackProxyOptions
      );
      if (resolved.missing || !resolved.state) {
        failPendingDelete(item.cid, {
          maxAttempts: MAX_CLEANUP_ATTEMPTS,
          permanent: Boolean(resolved.missing),
        });
        failed += 1;
        continue;
      }

      try {
        const res = await deleteGeminiConversation(resolved.state, item.cid, {
          authUser: resolved.authUser,
          proxyOptions: resolved.proxyOptions,
          signal,
        });
        if (res?.ok) {
          completePendingDelete(item.cid);
          deleted += 1;
        } else {
          const permanent = res?.status === 401 || res?.status === 403;
          failPendingDelete(item.cid, {
            maxAttempts: MAX_CLEANUP_ATTEMPTS,
            permanent,
          });
          failed += 1;
        }
      } catch (error) {
        const permanent = error?.status === 401 || error?.status === 403;
        failPendingDelete(item.cid, {
          maxAttempts: MAX_CLEANUP_ATTEMPTS,
          permanent,
        });
        failed += 1;
      }
    }

    return { skipped: false, attempted, deleted, failed, deferred };
  } finally {
    isSweepRunning = false;
  }
}

export async function scheduleImmediateCidCleanup({
  cid,
  connectionId = null,
  authUser = null,
  reason = "ephemeral_fallback",
  resolveAccount = null,
  proxyOptions = null,
  signal = undefined,
} = {}) {
  const cleanCid = typeof cid === "string" ? cid.trim() : "";
  if (!/^c_[a-z0-9_-]+$/i.test(cleanCid)) {
    return { ok: true, skipped: true, cid: cleanCid };
  }

  enqueuePendingDelete({
    cid: cleanCid,
    connectionId,
    authUser,
    reason,
  });

  const resolved = await resolveAccountForCleanup(
    { cid: cleanCid, connectionId, authUser, reason },
    resolveAccount,
    proxyOptions
  );
  if (resolved.missing || !resolved.state) {
    failPendingDelete(cleanCid, {
      maxAttempts: MAX_CLEANUP_ATTEMPTS,
      permanent: Boolean(resolved.missing),
    });
    return { ok: false, cid: cleanCid, error: "Account state unavailable" };
  }

  try {
    const res = await deleteGeminiConversation(resolved.state, cleanCid, {
      authUser: resolved.authUser,
      proxyOptions: resolved.proxyOptions,
      signal,
    });
    if (res?.ok) {
      completePendingDelete(cleanCid);
      return { ok: true, cid: cleanCid };
    }
    const permanent = res?.status === 401 || res?.status === 403;
    failPendingDelete(cleanCid, {
      maxAttempts: MAX_CLEANUP_ATTEMPTS,
      permanent,
    });
    return { ok: false, cid: cleanCid, status: res?.status };
  } catch (error) {
    const permanent = error?.status === 401 || error?.status === 403;
    failPendingDelete(cleanCid, {
      maxAttempts: MAX_CLEANUP_ATTEMPTS,
      permanent,
    });
    return { ok: false, cid: cleanCid, error: error?.message || "Delete failed" };
  }
}

export function ensureCleanupSweeperStarted({ resolveAccount = null } = {}) {
  if (typeof resolveAccount === "function") {
    defaultAccountResolver = resolveAccount;
  }
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return false;
  }
  if (sweepTimer) {
    return true;
  }
  sweepTimer = setInterval(() => {
    runCleanupPass({ resolveAccount: defaultAccountResolver }).catch(() => {});
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
  return true;
}

export function stopCleanupSweeper() {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
  defaultAccountResolver = null;
}
