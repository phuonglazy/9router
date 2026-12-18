// Background & on-demand cleanup worker for muse.ai conversation threads.
//
// Every turn that starts from `/thread/new` leaves a brand-new thread on the
// account sidebar. One-shot turns (no explicit `ses_` id from the client) are
// the main source of that clutter. This worker drains `pendingDeletes` from
// `sessionStore.js` through the Hatch Noise gateway so those threads disappear
// while multi-turn conversations stay untouched.
//
// Safety invariants:
//   - Only thread ids that came from `sessionStore` slots are ever queued, so
//     conversations created directly on muse.ai are never touched.
//   - `is_primary` threads are skipped even if they somehow get queued.
//   - `historyCleanup: "off"` disables the sweeper entirely.

import {
  claimMusePendingDeletes,
  completeMusePendingDelete,
  failMusePendingDelete,
  pruneExpiredMuseSessions,
  releaseMusePendingDelete,
} from "./sessionStore.js";
import {
  deleteMuseSession,
  listMuseSessions,
  openMuseGateway,
} from "./gatewayClient.js";

const SWEEP_INTERVAL_MS = 3 * 60 * 1000; // 3 minutes
const DEFAULT_BATCH_LIMIT = 5;
const DEFAULT_INTER_CALL_DELAY_MS = 300;
const MAX_CLEANUP_ATTEMPTS = 3;
const DEFAULT_HISTORY_CLEANUP_MODE = "auto";
export const HISTORY_CLEANUP_MODES = ["auto", "temporary", "off"];

let sweepTimer = null;
let isSweepRunning = false;
let defaultConnectionResolver = null;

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

function normalizeHistoryCleanupMode(mode) {
  const clean = typeof mode === "string" ? mode.trim().toLowerCase() : "";
  return HISTORY_CLEANUP_MODES.includes(clean) ? clean : null;
}

/**
 * Resolve the effective cleanup mode. An explicit override always wins, then
 * the dashboard setting, then `auto`.
 */
export async function resolveMuseHistoryCleanupSetting(overrideMode = null) {
  const explicit = normalizeHistoryCleanupMode(overrideMode);
  if (explicit) return explicit;

  try {
    const { getSettings } = await import("@/lib/localDb");
    const settings = await getSettings();
    const configured = settings?.providerStrategies?.["muse-web"]?.historyCleanup;
    const normalized = normalizeHistoryCleanupMode(configured);
    if (normalized) return normalized;
  } catch {
    /* fail-open when DB/settings are unavailable outside the Next runtime */
  }
  return DEFAULT_HISTORY_CLEANUP_MODE;
}

/**
 * Resolve a reusable gateway connection for a queued delete.
 *
 * `resolveConnection` may return an already-open `MuseGatewayConnection` (so a
 * whole batch shares one handshake) or the raw credentials needed to open one.
 */
async function resolveGatewayForCleanup(handle, customResolver = null, ownedByConn = null) {
  const connectionId = handle?.connectionId || null;
  const connKey = connectionId || "__default__";

  const fromResolved = async (resolved) => {
    if (!resolved) return null;
    if (resolved.defer) return { defer: true, gateway: null };
    if (resolved.missing) return { missing: true, gateway: null };
    if (resolved.gateway) return { missing: false, gateway: resolved.gateway };
    if (resolved.cookieHeader && resolved.WebSocketCtor) {
      const existingOwned = ownedByConn?.get(connKey);
      if (existingOwned) return { missing: false, gateway: existingOwned, owned: false };
      const gateway = await openMuseGateway({
        cookieHeader: resolved.cookieHeader,
        WebSocketCtor: resolved.WebSocketCtor,
        userAgent: resolved.userAgent,
      });
      ownedByConn?.set(connKey, gateway);
      return { missing: false, gateway, owned: true };
    }
    return null;
  };

  if (typeof customResolver === "function") {
    const out = await fromResolved(await customResolver(connectionId, handle));
    if (out) return out;
  }

  if (typeof defaultConnectionResolver === "function") {
    const out = await fromResolved(await defaultConnectionResolver(connectionId, handle));
    if (out) return out;
  }

  return { missing: true, gateway: null, reason: "no_gateway" };
}

/**
 * Drain one batch of queued deletes.
 *
 * @returns {Promise<{skipped:boolean,reason?:string,attempted:number,deleted:number,failed:number,deferred:number}>}
 */
export async function runMuseCleanupPass({
  limit = DEFAULT_BATCH_LIMIT,
  interCallDelayMs = DEFAULT_INTER_CALL_DELAY_MS,
  resolveConnection = null,
  historyCleanupMode = null,
  prune = true,
  gateway = null,
  signal = undefined,
} = {}) {
  if (isSweepRunning) {
    return {
      skipped: true,
      reason: "already_running",
      attempted: 0,
      deleted: 0,
      failed: 0,
      deferred: 0,
    };
  }

  const mode = await resolveMuseHistoryCleanupSetting(historyCleanupMode);
  if (mode === "off") {
    return {
      skipped: true,
      reason: "history_cleanup_off",
      attempted: 0,
      deleted: 0,
      failed: 0,
      deferred: 0,
    };
  }

  isSweepRunning = true;
  let attempted = 0;
  let deleted = 0;
  let failed = 0;
  let deferred = 0;
  const ownedGateways = [];
  const ownedByConn = new Map();
  const primaryCheckedGateways = new WeakMap();

  try {
    if (prune !== false) {
      pruneExpiredMuseSessions();
    }

    const batch = claimMusePendingDeletes(limit);
    if (batch.length === 0) {
      return { skipped: false, attempted: 0, deleted: 0, failed: 0, deferred: 0 };
    }

    const loadPrimaryIds = async (gw) => {
      if (!gw) return null;
      if (primaryCheckedGateways.has(gw)) {
        return primaryCheckedGateways.get(gw);
      }
      let primaryIds = null;
      try {
        const sessions = await listMuseSessions(gw);
        primaryIds = new Set(
          sessions.filter((entry) => entry?.is_primary).map((entry) => entry?.session_id)
        );
      } catch {
        primaryIds = null;
      }
      primaryCheckedGateways.set(gw, primaryIds);
      return primaryIds;
    };

    for (let index = 0; index < batch.length; index += 1) {
      if (signal?.aborted) break;
      if (index > 0 && interCallDelayMs > 0) {
        await sleepWithAbort(interCallDelayMs, signal);
        if (signal?.aborted) break;
      }

      const item = batch[index];
      let itemGateway = gateway;

      if (!itemGateway) {
        const resolved = await resolveGatewayForCleanup(item, resolveConnection, ownedByConn);
        if (resolved.defer) {
          releaseMusePendingDelete(item.sessionId);
          deferred += 1;
          continue;
        }
        if (resolved.missing || !resolved.gateway) {
          attempted += 1;
          failMusePendingDelete(item.sessionId, {
            maxAttempts: MAX_CLEANUP_ATTEMPTS,
            permanent: Boolean(resolved.missing),
          });
          failed += 1;
          continue;
        }
        itemGateway = resolved.gateway;
        if (resolved.owned) ownedGateways.push(resolved.gateway);
      }

      attempted += 1;
      const primaryIds = await loadPrimaryIds(itemGateway);
      if (primaryIds?.has(item.sessionId)) {
        completeMusePendingDelete(item.sessionId);
        continue;
      }

      const result = await deleteMuseSession(itemGateway, item.sessionId);
      if (result.ok) {
        completeMusePendingDelete(item.sessionId);
        deleted += 1;
      } else {
        failMusePendingDelete(item.sessionId, {
          maxAttempts: MAX_CLEANUP_ATTEMPTS,
          permanent: Boolean(result.permanent),
        });
        failed += 1;
      }
    }

    return { skipped: false, attempted, deleted, failed, deferred };
  } finally {
    for (const gw of ownedGateways) {
      try {
        gw.close();
      } catch {
        /* ignore close errors */
      }
    }
    isSweepRunning = false;
  }
}

/**
 * Delete a single thread right now (used when a slot is known to be dead).
 */
export async function deleteMuseThreadNow({
  sessionId,
  gateway = null,
  resolveConnection = null,
  connectionId = null,
  signal = undefined,
} = {}) {
  const cleanId = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!cleanId) return { ok: false, skipped: true, error: "missing session id" };

  let activeGateway = gateway;
  let ownedGateway = null;
  if (!activeGateway) {
    const resolved = await resolveGatewayForCleanup({ sessionId: cleanId, connectionId }, resolveConnection);
    if (resolved.missing || !resolved.gateway) {
      return { ok: false, error: resolved.reason || "gateway unavailable" };
    }
    activeGateway = resolved.gateway;
    if (resolved.owned) ownedGateway = resolved.gateway;
  }

  try {
    if (signal?.aborted) return { ok: false, aborted: true };
    const result = await deleteMuseSession(activeGateway, cleanId);
    return result;
  } finally {
    if (ownedGateway) {
      try {
        ownedGateway.close();
      } catch {
        /* ignore close errors */
      }
    }
  }
}

export function ensureMuseCleanupSweeperStarted({ resolveConnection = null } = {}) {
  if (typeof resolveConnection === "function") {
    defaultConnectionResolver = resolveConnection;
  }
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return false;
  }
  if (sweepTimer) return true;

  sweepTimer = setInterval(() => {
    runMuseCleanupPass({ resolveConnection: defaultConnectionResolver }).catch(() => {});
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
  return true;
}

export function stopMuseCleanupSweeper() {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
  defaultConnectionResolver = null;
}

export const MUSE_CLEANUP_INTERVAL_MS = SWEEP_INTERVAL_MS;
export const MUSE_CLEANUP_MAX_ATTEMPTS = MAX_CLEANUP_ATTEMPTS;
