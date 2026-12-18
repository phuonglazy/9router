// Session Continuity + Account Affinity + Resilient Delta-Sync store for Muse Web.
//
// Maps a 9Router `sessionKey` to per-connection slots storing `threadUrl`
// (`https://muse.ai/thread/<id>`), message/skeleton/system/tools fingerprints,
// stable `toolNonce`, and `uploadedMediaHashes` (no chat text or cookies ever persisted).

import fs from "node:fs";
import path from "node:path";
import { getWritableDataDir } from "../../utils/writableDataDir.js";
import { isMuseThreadUrl } from "./session.js";
import {
  computeConversationSkeletonFingerprint,
  computeMessagesFingerprint,
  computeSystemFingerprint,
  computeToolsFingerprint,
  deriveFirstTurnSessionKey,
  getNonSystemMessages,
  isMultiTurnBody,
} from "../gemini-web/sessionStore.js";

export {
  computeConversationSkeletonFingerprint,
  computeMessagesFingerprint,
  computeSystemFingerprint,
  computeToolsFingerprint,
  deriveFirstTurnSessionKey,
  getNonSystemMessages,
  isMultiTurnBody,
};

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
// A one-shot turn (no explicit `ses_` session id from the client, first turn
// only) leaves a throwaway thread on the account sidebar. Keep it just long
// enough for a follow-up turn that reuses it, then let the sweeper delete it.
export const ONE_SHOT_IDLE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const MAX_SESSIONS = 2000;
const MAX_CONNECTIONS_PER_SESSION = 16;
const MAX_UPLOADED_MEDIA_HASHES = 32;
const MAX_PENDING_DELETES = 500;
const DEFAULT_CONN_KEY = "__default__";
const PERSIST_DEBOUNCE_MS = 500;
const PERSIST_SCHEMA_VERSION = 2;
const VALID_THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const sessions = new Map();
const pendingDeletes = new Map();
const inFlightDeletes = new Set();
let loadedFromDisk = false;
let persistTimer = null;
let testPersistencePathOverride = undefined;

/**
 * Extract the muse.ai thread id from a stored thread URL.
 * Returns `null` when the URL is not a muse thread URL.
 */
export function extractMuseThreadId(threadUrl) {
  if (typeof threadUrl !== "string") return null;
  const match = /\/thread\/([0-9a-f-]{36})(?:$|[/?#])/i.exec(threadUrl.trim());
  if (!match) return null;
  return VALID_THREAD_ID_RE.test(match[1]) ? match[1].toLowerCase() : null;
}

/**
 * Total lifetime for a slot: one-shot threads expire much sooner than
 * multi-turn (`ses_`) conversations.
 */
export function getMuseSlotTtlMs(slot) {
  if (!slot) return SESSION_TTL_MS;
  const turn = Number.isInteger(slot.turnIndex) && slot.turnIndex > 0 ? slot.turnIndex : 1;
  return !slot.isExplicitSession && turn <= 1 ? ONE_SHOT_IDLE_TTL_MS : SESSION_TTL_MS;
}

function resolvePersistenceFilePath() {
  if (testPersistencePathOverride !== undefined) {
    return testPersistencePathOverride || null;
  }
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return null;
  }
  try {
    return path.join(getWritableDataDir(), "muse-web-sessions.json");
  } catch {
    return null;
  }
}

export function configureMuseSessionStorePersistenceForTests(customFilePath = null) {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  testPersistencePathOverride =
    customFilePath === undefined ? undefined : customFilePath ? String(customFilePath) : null;
  loadedFromDisk = false;
}

function sanitizeMediaHashes(list) {
  if (!Array.isArray(list)) return [];
  const unique = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== "string") continue;
    const clean = item.trim().slice(0, 32);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    unique.push(clean);
  }
  return unique.slice(-MAX_UPLOADED_MEDIA_HASHES);
}

function sanitizePersistedSlot(rawSlot, now) {
  if (!rawSlot || typeof rawSlot !== "object") return null;
  const threadUrl = typeof rawSlot.threadUrl === "string" ? rawSlot.threadUrl.trim() : "";
  if (!isMuseThreadUrl(threadUrl)) return null;
  const isExplicitSession = Boolean(rawSlot.isExplicitSession);
  const turnIndex =
    Number.isInteger(rawSlot.turnIndex) && rawSlot.turnIndex > 0 ? rawSlot.turnIndex : 1;
  const updatedAt = Number.isFinite(rawSlot.updatedAt) ? Number(rawSlot.updatedAt) : 0;
  const ttl = !isExplicitSession && turnIndex <= 1 ? ONE_SHOT_IDLE_TTL_MS : SESSION_TTL_MS;
  if (updatedAt <= 0 || now - updatedAt >= ttl) return null;

  return {
    connectionId:
      typeof rawSlot.connectionId === "string" && rawSlot.connectionId
        ? rawSlot.connectionId
        : null,
    threadUrl,
    turnIndex,
    isExplicitSession,
    sentNonSystemCount:
      Number.isInteger(rawSlot.sentNonSystemCount) && rawSlot.sentNonSystemCount >= 0
        ? rawSlot.sentNonSystemCount
        : 0,
    sentNonSystemHash:
      typeof rawSlot.sentNonSystemHash === "string" ? rawSlot.sentNonSystemHash : null,
    sentSkeletonHash:
      typeof rawSlot.sentSkeletonHash === "string" ? rawSlot.sentSkeletonHash : null,
    systemHash: typeof rawSlot.systemHash === "string" ? rawSlot.systemHash : null,
    toolsHash: typeof rawSlot.toolsHash === "string" ? rawSlot.toolsHash : null,
    toolNonce: typeof rawSlot.toolNonce === "string" ? rawSlot.toolNonce : null,
    uploadedMediaHashes: sanitizeMediaHashes(rawSlot.uploadedMediaHashes),
    updatedAt,
  };
}

function sanitizePendingDeleteItem(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object") return null;
  const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim().toLowerCase() : "";
  if (!VALID_THREAD_ID_RE.test(sessionId)) return null;
  return {
    sessionId,
    connectionId:
      typeof raw.connectionId === "string" && raw.connectionId ? raw.connectionId : null,
    reason: typeof raw.reason === "string" && raw.reason ? raw.reason : "stale",
    enqueuedAt: Number.isFinite(raw.enqueuedAt) ? Number(raw.enqueuedAt) : now,
    attempts: Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0,
  };
}

function isThreadStillTracked(threadId) {
  if (!threadId) return false;
  for (const entry of sessions.values()) {
    for (const slot of Object.values(entry?.byConnection ?? {})) {
      if (extractMuseThreadId(slot?.threadUrl) === threadId) return true;
    }
  }
  return false;
}

function enqueuePendingDeleteInternal({
  sessionId,
  connectionId = null,
  reason = "stale",
  now = Date.now(),
} = {}) {
  const cleanId =
    typeof sessionId === "string" ? sessionId.trim().toLowerCase() : "";
  if (!VALID_THREAD_ID_RE.test(cleanId)) return null;

  const existing = pendingDeletes.get(cleanId);
  if (existing) {
    if (!existing.connectionId && connectionId) existing.connectionId = String(connectionId);
    if (reason && !existing.reason) existing.reason = String(reason);
    return existing;
  }

  while (pendingDeletes.size >= MAX_PENDING_DELETES) {
    const oldestId = pendingDeletes.keys().next().value;
    if (!oldestId) break;
    pendingDeletes.delete(oldestId);
    inFlightDeletes.delete(oldestId);
  }

  const record = {
    sessionId: cleanId,
    connectionId: typeof connectionId === "string" && connectionId ? connectionId : null,
    reason: typeof reason === "string" && reason ? reason : "stale",
    enqueuedAt: now,
    attempts: 0,
  };
  pendingDeletes.set(cleanId, record);
  return record;
}

/**
 * Queue a thread for deletion if no remaining slot still points at it.
 * This is what keeps the user's sidebar clean without ever touching threads
 * that 9router did not create (they are never in `sessions`).
 */
function maybeEnqueueRemovedSlot(slot, reason = "stale", now = Date.now()) {
  const threadId = extractMuseThreadId(slot?.threadUrl);
  if (!threadId) return false;
  if (isThreadStillTracked(threadId)) return false;
  return Boolean(
    enqueuePendingDeleteInternal({
      sessionId: threadId,
      connectionId: slot.connectionId || null,
      reason,
      now,
    })
  );
}

function pruneExpired(now = Date.now()) {
  for (const [key, entry] of sessions.entries()) {
    let mutated = false;
    for (const [connKey, slot] of Object.entries(entry?.byConnection ?? {})) {
      if (now - slot.updatedAt >= getMuseSlotTtlMs(slot)) {
        delete entry.byConnection[connKey];
        maybeEnqueueRemovedSlot(slot, "expired", now);
        mutated = true;
      }
    }
    if (mutated && Object.keys(entry.byConnection ?? {}).length === 0) {
      sessions.delete(key);
    }
  }
}

function ensureLoadedFromDisk() {
  if (loadedFromDisk) return;
  loadedFromDisk = true;

  const filePath = resolvePersistenceFilePath();
  if (!filePath) return;

  try {
    if (!fs.existsSync(filePath)) return;
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw || !raw.trim()) return;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.sessions)) return;

    const now = Date.now();
    for (const item of parsed.sessions) {
      if (sessions.size >= MAX_SESSIONS) break;
      const key = typeof item?.key === "string" ? item.key.trim() : "";
      if (!key || sessions.has(key)) continue;
      const entryUpdatedAt = Number.isFinite(item.updatedAt) ? Number(item.updatedAt) : 0;
      if (entryUpdatedAt <= 0 || now - entryUpdatedAt >= SESSION_TTL_MS) continue;
      if (!item.byConnection || typeof item.byConnection !== "object") continue;

      const byConnection = {};
      const slotEntries = Object.entries(item.byConnection).slice(0, MAX_CONNECTIONS_PER_SESSION);
      for (const [connKey, rawSlot] of slotEntries) {
        const cleanSlot = sanitizePersistedSlot(rawSlot, now);
        if (cleanSlot) {
          byConnection[connKey] = cleanSlot;
        }
      }
      if (Object.keys(byConnection).length === 0) continue;

      sessions.set(key, {
        lastConnectionId:
          typeof item.lastConnectionId === "string" && item.lastConnectionId
            ? item.lastConnectionId
            : null,
        byConnection,
        updatedAt: entryUpdatedAt,
      });
    }

    if (Array.isArray(parsed?.pendingDeletes)) {
      for (const rawItem of parsed.pendingDeletes) {
        if (pendingDeletes.size >= MAX_PENDING_DELETES) break;
        const cleanItem = sanitizePendingDeleteItem(rawItem, now);
        if (cleanItem && !pendingDeletes.has(cleanItem.sessionId)) {
          pendingDeletes.set(cleanItem.sessionId, cleanItem);
        }
      }
    }
  } catch {
    /* fail-open when disk cache is unreadable or corrupt */
  }
}

export function flushMuseSessionStoreToDisk() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const filePath = resolvePersistenceFilePath();
  if (!filePath) return false;

  try {
    const now = Date.now();
    pruneExpired(now);

    const serializedSessions = [];
    for (const [key, entry] of sessions.entries()) {
      if (!entry?.byConnection) continue;
      const cleanByConn = {};
      for (const [connKey, slot] of Object.entries(entry.byConnection)) {
        const cleanSlot = sanitizePersistedSlot(slot, now);
        if (cleanSlot) {
          cleanByConn[connKey] = cleanSlot;
        }
      }
      if (Object.keys(cleanByConn).length === 0) continue;
      serializedSessions.push({
        key,
        lastConnectionId: entry.lastConnectionId || null,
        updatedAt: entry.updatedAt || now,
        byConnection: cleanByConn,
      });
    }

    const serializedPendingDeletes = [];
    for (const item of pendingDeletes.values()) {
      const cleanItem = sanitizePendingDeleteItem(item, now);
      if (cleanItem) serializedPendingDeletes.push(cleanItem);
    }

    const payloadStr = JSON.stringify(
      {
        version: PERSIST_SCHEMA_VERSION,
        savedAt: now,
        sessions: serializedSessions,
        pendingDeletes: serializedPendingDeletes,
      },
      null,
      2
    );

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp.${process.pid}`;
    try {
      fs.writeFileSync(tmpPath, payloadStr, "utf8");
      fs.renameSync(tmpPath, filePath);
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        /* ignore cleanup error */
      }
      fs.writeFileSync(filePath, payloadStr, "utf8");
    }
    return true;
  } catch {
    return false;
  }
}

function schedulePersistToDisk() {
  if (!resolvePersistenceFilePath()) return;
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushMuseSessionStoreToDisk();
  }, PERSIST_DEBOUNCE_MS);
  persistTimer.unref?.();
}

export function getPinnedMuseConnectionId(sessionId, fallbackBody = null) {
  ensureLoadedFromDisk();
  const candidates = [
    typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null,
    fallbackBody && isMultiTurnBody(fallbackBody) ? deriveFirstTurnSessionKey(fallbackBody) : null,
  ].filter(Boolean);

  const now = Date.now();
  for (const key of candidates) {
    const entry = sessions.get(key);
    if (!entry) continue;
    if (now - entry.updatedAt >= SESSION_TTL_MS) {
      sessions.delete(key);
      continue;
    }
    if (entry.lastConnectionId) return entry.lastConnectionId;
  }
  return null;
}

export function getMuseConversationState(sessionId, connectionId = null, fallbackBody = null) {
  ensureLoadedFromDisk();
  const candidates = [
    typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null,
    fallbackBody && isMultiTurnBody(fallbackBody) ? deriveFirstTurnSessionKey(fallbackBody) : null,
  ].filter(Boolean);

  const now = Date.now();
  for (const key of candidates) {
    const entry = sessions.get(key);
    if (!entry) continue;

    if (now - entry.updatedAt >= SESSION_TTL_MS) {
      sessions.delete(key);
      continue;
    }

    const connKey = connectionId
      ? String(connectionId)
      : entry.lastConnectionId || DEFAULT_CONN_KEY;
    const slot = entry.byConnection?.[connKey];
    if (!slot) continue;

    if (now - slot.updatedAt >= getMuseSlotTtlMs(slot)) {
      delete entry.byConnection[connKey];
      maybeEnqueueRemovedSlot(slot, "expired", now);
      if (Object.keys(entry.byConnection).length === 0) sessions.delete(key);
      continue;
    }

    if (connectionId && slot.connectionId && slot.connectionId !== connectionId) {
      continue;
    }

    if (!isMuseThreadUrl(slot.threadUrl)) continue;

    // Touch LRU order
    sessions.delete(key);
    entry.updatedAt = now;
    slot.updatedAt = now;
    sessions.set(key, entry);
    schedulePersistToDisk();

    return {
      connectionId: slot.connectionId,
      threadUrl: slot.threadUrl,
      turnIndex: slot.turnIndex || 1,
      isExplicitSession: Boolean(slot.isExplicitSession),
      sentNonSystemCount: Number.isInteger(slot.sentNonSystemCount) ? slot.sentNonSystemCount : 0,
      sentNonSystemHash: slot.sentNonSystemHash || null,
      sentSkeletonHash: slot.sentSkeletonHash || null,
      systemHash: slot.systemHash || null,
      toolsHash: slot.toolsHash || null,
      toolNonce: slot.toolNonce || null,
      uploadedMediaHashes: sanitizeMediaHashes(slot.uploadedMediaHashes),
    };
  }

  return null;
}

export function saveMuseConversationState(
  sessionId,
  {
    connectionId = null,
    threadUrl,
    turnIndex = 1,
    isExplicitSession = false,
    sentNonSystemCount = 0,
    sentNonSystemHash = null,
    sentSkeletonHash = null,
    systemHash = null,
    toolsHash = null,
    toolNonce = null,
    uploadedMediaHashes = [],
    fallbackBody = null,
  } = {}
) {
  ensureLoadedFromDisk();
  const cleanThreadUrl = typeof threadUrl === "string" ? threadUrl.trim() : "";
  if (!isMuseThreadUrl(cleanThreadUrl)) return null;

  const primaryKey = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null;
  const fallbackKey = fallbackBody ? deriveFirstTurnSessionKey(fallbackBody) : null;
  const keys = [...new Set([primaryKey, fallbackKey].filter(Boolean))];
  if (keys.length === 0) return null;

  const now = Date.now();
  if (sessions.size >= MAX_SESSIONS) {
    pruneExpired(now);
    while (sessions.size >= MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (!oldestKey) break;
      const evicted = sessions.get(oldestKey);
      sessions.delete(oldestKey);
      for (const slot of Object.values(evicted?.byConnection ?? {})) {
        maybeEnqueueRemovedSlot(slot, "lru_evicted", now);
      }
    }
  }

  const connKey = connectionId ? String(connectionId) : DEFAULT_CONN_KEY;
  const record = {
    connectionId: connectionId || null,
    threadUrl: cleanThreadUrl,
    turnIndex: Number.isInteger(turnIndex) && turnIndex > 0 ? turnIndex : 1,
    isExplicitSession: Boolean(isExplicitSession),
    sentNonSystemCount:
      Number.isInteger(sentNonSystemCount) && sentNonSystemCount >= 0 ? sentNonSystemCount : 0,
    sentNonSystemHash: sentNonSystemHash || null,
    sentSkeletonHash: sentSkeletonHash || null,
    systemHash: systemHash || null,
    toolsHash: toolsHash || null,
    toolNonce: toolNonce || null,
    uploadedMediaHashes: sanitizeMediaHashes(uploadedMediaHashes),
    updatedAt: now,
  };

  for (const key of keys) {
    const existing = sessions.get(key);
    const isFreshExisting = existing && now - existing.updatedAt < SESSION_TTL_MS;
    const byConnection =
      isFreshExisting && existing.byConnection ? { ...existing.byConnection } : {};
    // Detach the old entry first so `isThreadStillTracked` cannot see the slot
    // we are about to orphan.
    if (sessions.has(key)) sessions.delete(key);
    // A slot being replaced mid-conversation orphans its old thread.
    const replacedSlot = byConnection[connKey];
    if (replacedSlot && replacedSlot.threadUrl !== cleanThreadUrl) {
      delete byConnection[connKey];
      maybeEnqueueRemovedSlot(replacedSlot, "superseded", now);
    }
    byConnection[connKey] = { ...record };

    const slotKeys = Object.keys(byConnection);
    if (slotKeys.length > MAX_CONNECTIONS_PER_SESSION) {
      slotKeys
        .sort((a, b) => (byConnection[a]?.updatedAt || 0) - (byConnection[b]?.updatedAt || 0))
        .slice(0, slotKeys.length - MAX_CONNECTIONS_PER_SESSION)
        .forEach((oldSlotKey) => {
          maybeEnqueueRemovedSlot(byConnection[oldSlotKey], "lru_evicted", now);
          delete byConnection[oldSlotKey];
        });
    }

    const nextEntry = {
      lastConnectionId:
        connectionId || (isFreshExisting ? existing.lastConnectionId : null) || null,
      byConnection,
      updatedAt: now,
    };

    if (sessions.has(key)) {
      sessions.delete(key);
    }
    sessions.set(key, nextEntry);
  }
  schedulePersistToDisk();
  return record;
}

export function clearMuseConnectionConversationState(
  sessionId,
  connectionId = null,
  fallbackBody = null
) {
  ensureLoadedFromDisk();
  const connKey = connectionId ? String(connectionId) : DEFAULT_CONN_KEY;
  const candidates = [
    ...new Set(
      [
        typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null,
        fallbackBody ? deriveFirstTurnSessionKey(fallbackBody) : null,
      ].filter(Boolean)
    ),
  ];

  let mutated = false;
  for (const key of candidates) {
    const entry = sessions.get(key);
    if (!entry || !entry.byConnection) continue;
    if (connKey in entry.byConnection) {
      const removed = entry.byConnection[connKey];
      delete entry.byConnection[connKey];
      maybeEnqueueRemovedSlot(removed, "cleared", Date.now());
      mutated = true;
    }
    const remainingSlots = Object.values(entry.byConnection);
    if (remainingSlots.length === 0) {
      sessions.delete(key);
    } else if (entry.lastConnectionId === (connectionId || null)) {
      const mostRecent = [...remainingSlots].sort(
        (a, b) => (b?.updatedAt || 0) - (a?.updatedAt || 0)
      )[0];
      entry.lastConnectionId = mostRecent?.connectionId || null;
    }
  }
  if (mutated) {
    schedulePersistToDisk();
  }
}

export function clearMuseConversationState(sessionId) {
  if (!sessionId) return;
  ensureLoadedFromDisk();
  const entry = sessions.get(sessionId);
  if (!entry) return;
  sessions.delete(sessionId);
  for (const slot of Object.values(entry.byConnection ?? {})) {
    maybeEnqueueRemovedSlot(slot, "cleared", Date.now());
  }
  schedulePersistToDisk();
}

// ── pending delete queue ────────────────────────────────────────────────────

/**
 * Queue a thread id for deletion. Used when a caller knows the thread should
 * disappear but has no live gateway connection handy.
 */
export function enqueueMusePendingDelete({ sessionId, connectionId = null, reason = "manual" } = {}) {
  const record = enqueuePendingDeleteInternal({ sessionId, connectionId, reason });
  if (record) schedulePersistToDisk();
  return record;
}

/**
 * Claim up to `limit` queued deletes, marking them in flight so concurrent
 * sweeps never double-delete the same thread.
 */
export function claimMusePendingDeletes(limit = 5) {
  ensureLoadedFromDisk();
  const claimed = [];
  for (const [sessionId, item] of pendingDeletes) {
    if (claimed.length >= limit) break;
    if (inFlightDeletes.has(sessionId)) continue;
    inFlightDeletes.add(sessionId);
    claimed.push({ ...item });
  }
  return claimed;
}

export function releaseMusePendingDelete(sessionId) {
  const cleanId = typeof sessionId === "string" ? sessionId.trim().toLowerCase() : "";
  if (!cleanId) return false;
  return inFlightDeletes.delete(cleanId);
}

export function completeMusePendingDelete(sessionId) {
  const cleanId = typeof sessionId === "string" ? sessionId.trim().toLowerCase() : "";
  inFlightDeletes.delete(cleanId);
  const removed = pendingDeletes.delete(cleanId);
  if (removed) schedulePersistToDisk();
  return removed;
}

export function failMusePendingDelete(sessionId, { maxAttempts = 3, permanent = false } = {}) {
  const cleanId = typeof sessionId === "string" ? sessionId.trim().toLowerCase() : "";
  inFlightDeletes.delete(cleanId);
  const item = pendingDeletes.get(cleanId);
  if (!item) return false;

  item.attempts += 1;
  const exhausted = permanent || item.attempts >= maxAttempts;
  if (exhausted) {
    pendingDeletes.delete(cleanId);
  }
  schedulePersistToDisk();
  return !exhausted;
}

export function getMusePendingDeletes() {
  ensureLoadedFromDisk();
  return Array.from(pendingDeletes.values()).map((item) => ({ ...item }));
}

export function pruneExpiredMuseSessions(now = Date.now()) {
  ensureLoadedFromDisk();
  pruneExpired(now);
  schedulePersistToDisk();
}

export function resetMuseSessionStoreForTests() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  sessions.clear();
  pendingDeletes.clear();
  inFlightDeletes.clear();
  loadedFromDisk = false;
}
