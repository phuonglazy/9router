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
const MAX_SESSIONS = 2000;
const MAX_CONNECTIONS_PER_SESSION = 16;
const MAX_UPLOADED_MEDIA_HASHES = 32;
const DEFAULT_CONN_KEY = "__default__";
const PERSIST_DEBOUNCE_MS = 500;
const PERSIST_SCHEMA_VERSION = 1;

const sessions = new Map();
let loadedFromDisk = false;
let persistTimer = null;
let testPersistencePathOverride = undefined;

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
  const updatedAt = Number.isFinite(rawSlot.updatedAt) ? Number(rawSlot.updatedAt) : 0;
  if (updatedAt <= 0 || now - updatedAt >= SESSION_TTL_MS) return null;

  return {
    connectionId:
      typeof rawSlot.connectionId === "string" && rawSlot.connectionId
        ? rawSlot.connectionId
        : null,
    threadUrl,
    turnIndex: Number.isInteger(rawSlot.turnIndex) && rawSlot.turnIndex > 0 ? rawSlot.turnIndex : 1,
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

function pruneExpired(now = Date.now()) {
  for (const [key, entry] of sessions.entries()) {
    if (now - entry.updatedAt >= SESSION_TTL_MS) {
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

    const payloadStr = JSON.stringify(
      {
        version: PERSIST_SCHEMA_VERSION,
        savedAt: now,
        sessions: serializedSessions,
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

    if (now - slot.updatedAt >= SESSION_TTL_MS) {
      delete entry.byConnection[connKey];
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

    return {
      connectionId: slot.connectionId,
      threadUrl: slot.threadUrl,
      turnIndex: slot.turnIndex || 1,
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
      sessions.delete(oldestKey);
    }
  }

  const connKey = connectionId ? String(connectionId) : DEFAULT_CONN_KEY;
  const record = {
    connectionId: connectionId || null,
    threadUrl: cleanThreadUrl,
    turnIndex: Number.isInteger(turnIndex) && turnIndex > 0 ? turnIndex : 1,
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
    byConnection[connKey] = { ...record };

    const slotKeys = Object.keys(byConnection);
    if (slotKeys.length > MAX_CONNECTIONS_PER_SESSION) {
      slotKeys
        .sort((a, b) => (byConnection[a]?.updatedAt || 0) - (byConnection[b]?.updatedAt || 0))
        .slice(0, slotKeys.length - MAX_CONNECTIONS_PER_SESSION)
        .forEach((oldSlotKey) => {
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
      delete entry.byConnection[connKey];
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
  if (sessions.delete(sessionId)) {
    schedulePersistToDisk();
  }
}

export function resetMuseSessionStoreForTests() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  sessions.clear();
  loadedFromDisk = false;
}
