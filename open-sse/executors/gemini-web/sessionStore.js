// Session Continuity + Account Affinity store for Gemini Web.
//
// Maps a 9router `sessionId` to `{ connectionId, cid, rid, rcid, model, turnIndex, updatedAt }`.
// - `getPinnedConnectionId(sessionId)` lets `src/sse/handlers/chat.js` pass
//   `preferredConnectionId` so follow-up turns stick to the same Google account.
// - `getConversationState(sessionId, connectionId, resolvedModel)` returns the
//   `[cid, rid, rcid]` handle ONLY when both `connectionId` and canonical `model`
//   match. If the user switched models or `accountFallback` failed over to a backup
//   Google account, it returns `null` so a clean session starts on the new account
//   (while full message history still travels in the prompt text).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getWritableDataDir } from "../../utils/writableDataDir.js";
import { MODEL_ALIASES, splitPublicModel } from "./protocol.js";

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
export const ONE_SHOT_IDLE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const MAX_SESSIONS = 2000;
const MAX_CONNECTIONS_PER_SESSION = 16;
const MAX_PENDING_DELETES = 500;
const DEFAULT_CONN_KEY = "__default__";
const PERSIST_DEBOUNCE_MS = 500;
const PERSIST_SCHEMA_VERSION = 1;
const VALID_CID_RE = /^c_[a-z0-9_-]+$/i;

const sessions = new Map();
const pendingDeletes = new Map();
const inFlightDeletes = new Set();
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
    return path.join(getWritableDataDir(), "gemini-web-sessions.json");
  } catch {
    return null;
  }
}

export function configureSessionStorePersistenceForTests(customFilePath = null) {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  testPersistencePathOverride =
    customFilePath === undefined ? undefined : customFilePath ? String(customFilePath) : null;
  loadedFromDisk = false;
}

function getSlotTtlMs(slot) {
  if (!slot) return SESSION_TTL_MS;
  const turn = Number.isInteger(slot.turnIndex) && slot.turnIndex > 0 ? slot.turnIndex : 1;
  return !slot.isExplicitSession && turn <= 1 ? ONE_SHOT_IDLE_TTL_MS : SESSION_TTL_MS;
}

function normalizeAuthUser(value) {
  if (value === undefined || value === null || value === "") return null;
  return String(value);
}

function sanitizePersistedSlot(rawSlot, now) {
  if (!rawSlot || typeof rawSlot !== "object") return null;
  const cid = typeof rawSlot.cid === "string" ? rawSlot.cid.trim() : "";
  const rid = typeof rawSlot.rid === "string" ? rawSlot.rid.trim() : "";
  const rcid = typeof rawSlot.rcid === "string" ? rawSlot.rcid.trim() : "";
  if (!cid || !rid || !rcid) return null;
  const turnIndex = Number.isInteger(rawSlot.turnIndex) && rawSlot.turnIndex > 0 ? rawSlot.turnIndex : 1;
  const isExplicitSession = Boolean(rawSlot.isExplicitSession);
  const authUser = normalizeAuthUser(rawSlot.authUser);
  const ttl = !isExplicitSession && turnIndex <= 1 ? ONE_SHOT_IDLE_TTL_MS : SESSION_TTL_MS;
  const updatedAt = Number.isFinite(rawSlot.updatedAt) ? Number(rawSlot.updatedAt) : 0;
  if (updatedAt <= 0 || now - updatedAt >= ttl) return null;

  return {
    connectionId: typeof rawSlot.connectionId === "string" && rawSlot.connectionId ? rawSlot.connectionId : null,
    cid,
    rid,
    rcid,
    model: typeof rawSlot.model === "string" ? rawSlot.model : "",
    turnIndex,
    isExplicitSession,
    authUser,
    sentNonSystemCount:
      Number.isInteger(rawSlot.sentNonSystemCount) && rawSlot.sentNonSystemCount >= 0
        ? rawSlot.sentNonSystemCount
        : 0,
    sentNonSystemHash: typeof rawSlot.sentNonSystemHash === "string" ? rawSlot.sentNonSystemHash : null,
    sentSkeletonHash: typeof rawSlot.sentSkeletonHash === "string" ? rawSlot.sentSkeletonHash : null,
    systemHash: typeof rawSlot.systemHash === "string" ? rawSlot.systemHash : null,
    toolsHash: typeof rawSlot.toolsHash === "string" ? rawSlot.toolsHash : null,
    toolNonce: typeof rawSlot.toolNonce === "string" ? rawSlot.toolNonce : null,
    answeredModelId: typeof rawSlot.answeredModelId === "string" ? rawSlot.answeredModelId : null,
    answeredModelName: typeof rawSlot.answeredModelName === "string" ? rawSlot.answeredModelName : null,
    updatedAt,
  };
}

function sanitizePendingDeleteItem(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object") return null;
  const cid = typeof raw.cid === "string" ? raw.cid.trim() : "";
  if (!VALID_CID_RE.test(cid)) return null;
  return {
    cid,
    connectionId: typeof raw.connectionId === "string" && raw.connectionId ? raw.connectionId : null,
    authUser: normalizeAuthUser(raw.authUser),
    reason: typeof raw.reason === "string" && raw.reason ? raw.reason : "stale",
    enqueuedAt: Number.isFinite(raw.enqueuedAt) ? Number(raw.enqueuedAt) : now,
    attempts: Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0,
  };
}

function isCidStillTracked(cid) {
  if (!cid) return false;
  for (const entry of sessions.values()) {
    if (!entry?.byConnection) continue;
    for (const slot of Object.values(entry.byConnection)) {
      if (slot?.cid === cid) return true;
    }
  }
  return false;
}

function enqueuePendingDeleteInternal({
  cid,
  connectionId = null,
  authUser = null,
  reason = "stale",
  now = Date.now(),
} = {}) {
  const cleanCid = typeof cid === "string" ? cid.trim() : "";
  if (!VALID_CID_RE.test(cleanCid)) return null;

  const existing = pendingDeletes.get(cleanCid);
  if (existing) {
    if (!existing.connectionId && connectionId) existing.connectionId = String(connectionId);
    if (!existing.authUser && authUser != null && authUser !== "") {
      existing.authUser = normalizeAuthUser(authUser);
    }
    if (reason && !existing.reason) existing.reason = String(reason);
    return existing;
  }

  while (pendingDeletes.size >= MAX_PENDING_DELETES) {
    const oldestCid = pendingDeletes.keys().next().value;
    if (!oldestCid) break;
    pendingDeletes.delete(oldestCid);
    inFlightDeletes.delete(oldestCid);
  }

  const record = {
    cid: cleanCid,
    connectionId: typeof connectionId === "string" && connectionId ? connectionId : null,
    authUser: normalizeAuthUser(authUser),
    reason: typeof reason === "string" && reason ? reason : "stale",
    enqueuedAt: now,
    attempts: 0,
  };
  pendingDeletes.set(cleanCid, record);
  return record;
}

function maybeEnqueueRemovedSlot(slot, reason = "stale", now = Date.now()) {
  if (!slot?.cid || !VALID_CID_RE.test(slot.cid)) return false;
  if (isCidStillTracked(slot.cid)) return false;
  return Boolean(
    enqueuePendingDeleteInternal({
      cid: slot.cid,
      connectionId: slot.connectionId || null,
      authUser: slot.authUser ?? null,
      reason,
      now,
    })
  );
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

    const now = Date.now();
    if (Array.isArray(parsed?.pendingDeletes)) {
      for (const rawItem of parsed.pendingDeletes) {
        if (pendingDeletes.size >= MAX_PENDING_DELETES) break;
        const cleanItem = sanitizePendingDeleteItem(rawItem, now);
        if (cleanItem && !pendingDeletes.has(cleanItem.cid)) {
          pendingDeletes.set(cleanItem.cid, cleanItem);
        }
      }
    }

    if (!Array.isArray(parsed?.sessions)) return;

    const expiredSlotsFromDisk = [];
    for (const item of parsed.sessions) {
      if (sessions.size >= MAX_SESSIONS) break;
      const key = typeof item?.key === "string" ? item.key.trim() : "";
      if (!key || sessions.has(key)) continue;
      if (!item.byConnection || typeof item.byConnection !== "object") continue;

      const entryUpdatedAt = Number.isFinite(item.updatedAt) ? Number(item.updatedAt) : 0;
      const entryExpired = entryUpdatedAt <= 0 || now - entryUpdatedAt >= SESSION_TTL_MS;

      const byConnection = {};
      const slotEntries = Object.entries(item.byConnection).slice(0, MAX_CONNECTIONS_PER_SESSION);
      for (const [connKey, rawSlot] of slotEntries) {
        const cleanSlot = entryExpired ? null : sanitizePersistedSlot(rawSlot, now);
        if (cleanSlot) {
          byConnection[connKey] = cleanSlot;
        } else if (rawSlot && typeof rawSlot.cid === "string" && VALID_CID_RE.test(rawSlot.cid.trim())) {
          expiredSlotsFromDisk.push({
            cid: rawSlot.cid.trim(),
            connectionId:
              typeof rawSlot.connectionId === "string" && rawSlot.connectionId ? rawSlot.connectionId : null,
            authUser: normalizeAuthUser(rawSlot.authUser),
          });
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

    for (const slot of expiredSlotsFromDisk) {
      maybeEnqueueRemovedSlot(slot, "expired", now);
    }
  } catch {
    /* fail-open when disk cache is unreadable or corrupt */
  }
}

export function flushSessionStoreToDisk() {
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
      if (cleanItem) {
        serializedPendingDeletes.push(cleanItem);
      }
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
    flushSessionStoreToDisk();
  }, PERSIST_DEBOUNCE_MS);
  persistTimer.unref?.();
}

function sha24(value) {
  return crypto
    .createHash("sha256")
    .update(String(value ?? ""))
    .digest("hex")
    .slice(0, 24);
}

function stableStringify(val) {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(",")}]`;
  const keys = Object.keys(val).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(val[k])}`).join(",")}}`;
}

export function getNonSystemMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.filter(
    (m) => m && typeof m === "object" && m.role !== "system" && m.role !== "developer"
  );
}

function summarizeNonTextParts(msg) {
  const summaries = [];
  if (Array.isArray(msg?.content)) {
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "text" || part.type === "input_text" || !part.type) continue;
      const rawRef =
        part.image_url?.url ||
        part.url ||
        part.file?.file_data ||
        part.file?.file_url ||
        part.file_data ||
        part.file_url ||
        part.video_url?.url ||
        (typeof part.video_url === "string" ? part.video_url : "") ||
        part.audio_url?.url ||
        (typeof part.audio_url === "string" ? part.audio_url : "") ||
        part.input_audio?.data ||
        part.source?.data ||
        part.source?.url ||
        "";
      summaries.push({
        t: String(part.type),
        n: String(part.file?.filename || part.filename || part.title || ""),
        h: rawRef ? sha24(rawRef).slice(0, 12) : "",
      });
    }
  }
  for (const list of [msg?.attachments, msg?.experimental_attachments, msg?.images]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const rawRef = typeof item === "string" ? item : item?.url || "";
      summaries.push({
        t: "att",
        n: typeof item === "object" && item?.name ? String(item.name) : "",
        h: rawRef ? sha24(rawRef).slice(0, 12) : "",
      });
    }
  }
  return summaries;
}

export function computeMessagesFingerprint(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return sha24("msgs:[]");
  const canonical = messages.map((m) => {
    if (!m || typeof m !== "object") return null;
    const calls = Array.isArray(m.tool_calls)
      ? m.tool_calls.map((tc) => ({
          id: typeof tc?.id === "string" ? tc.id : "",
          name: typeof tc?.function?.name === "string" ? tc.function.name : "",
          args:
            typeof tc?.function?.arguments === "string"
              ? tc.function.arguments
              : stableStringify(tc?.function?.arguments || {}),
        }))
      : [];
    return {
      role: String(m.role || ""),
      text: extractMessageText(m.content),
      toolCallId: typeof m.tool_call_id === "string" ? m.tool_call_id : "",
      toolCalls: calls,
      media: summarizeNonTextParts(m),
    };
  });
  return sha24(`msgs:${JSON.stringify(canonical)}`);
}

export function computeConversationSkeletonFingerprint(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return sha24("skel:[]");
  const canonical = messages.map((m) => {
    if (!m || typeof m !== "object") return null;
    const role = String(m.role || "");
    const text = extractMessageText(m.content);
    const media = summarizeNonTextParts(m);

    if (role === "tool" || role === "function") {
      return {
        role,
        toolCallId: typeof m.tool_call_id === "string" ? m.tool_call_id : "",
        hasContent: Boolean(text.trim() || media.length > 0),
      };
    }

    const calls = Array.isArray(m.tool_calls)
      ? m.tool_calls.map((tc) => ({
          id: typeof tc?.id === "string" ? tc.id : "",
          name: typeof tc?.function?.name === "string" ? tc.function.name : "",
          args:
            typeof tc?.function?.arguments === "string"
              ? tc.function.arguments
              : stableStringify(tc?.function?.arguments || {}),
        }))
      : [];

    return {
      role,
      text,
      toolCallId: "",
      toolCalls: calls,
      media,
    };
  });
  return sha24(`skel:${JSON.stringify(canonical)}`);
}

export function normalizeSystemTextForFingerprint(text) {
  if (typeof text !== "string" || !text) return "";
  let cleaned = text;
  // Strip volatile IDE / CLI reminders and git status snapshots that change per turn
  cleaned = cleaned.replace(
    /<\s*system-reminder\b[^>]*>[\s\S]*?<\s*\/\s*system-reminder\s*>/gi,
    ""
  );
  cleaned = cleaned.replace(
    /<\s*git[-_ ]?status\b[^>]*>[\s\S]*?<\s*\/\s*git[-_ ]?status\s*>/gi,
    ""
  );
  // Normalize volatile current date / time / timestamp metadata lines
  cleaned = cleaned.replace(
    /(^|\n)[ \t]*(?:[-*][ \t]*)?(?:Current|Today'?s)[ \t]+(?:date|time|local[ \t]+time|date[ \t]+and[ \t]+time|timestamp)\b[^\n]*/gi,
    "$1<DATE>"
  );
  cleaned = cleaned.replace(
    /(\b(?:date|time|timestamp)\s*:\s*)20\d{2}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/gi,
    "$1<DATE>"
  );
  return cleaned
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function computeSystemFingerprint(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return sha24("sys:[]");
  const sysBlocks = messages
    .filter((m) => m && (m.role === "system" || m.role === "developer"))
    .map((m) => `${m.role}:${normalizeSystemTextForFingerprint(extractMessageText(m.content))}`);
  return sha24(`sys:${JSON.stringify(sysBlocks)}`);
}

export function computeToolsFingerprint(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return sha24("tools:[]");
  const normalized = tools.map((t) => {
    const fn = t?.function || t || {};
    return {
      name: typeof fn.name === "string" ? fn.name : "",
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: fn.parameters ?? null,
    };
  });
  return sha24(`tools:${stableStringify(normalized)}`);
}

function normalizeModelForContinuity(model) {
  if (!model) return "";
  const raw = String(model)
    .replace(/\([^()]+\)\s*$/, "")
    .trim()
    .toLowerCase();
  const [family] = splitPublicModel(raw);
  if (family) return `gemini-4-${family}`;
  return MODEL_ALIASES[raw] || raw;
}

function stripToolProtocolReminder(text) {
  if (typeof text !== "string") return "";
  const idx = text.indexOf("[Client protocol reminder:");
  const cleaned = idx !== -1 ? text.slice(0, idx) : text;
  return cleaned.trim();
}

function extractMessageText(content) {
  if (typeof content === "string") return stripToolProtocolReminder(content);
  if (Array.isArray(content)) {
    const joined = content
      .map((p) => {
        if (typeof p === "string") return p.trim();
        if (!p || typeof p !== "object") return "";
        if (
          (p.type === "text" || p.type === "input_text" || !p.type) &&
          typeof p.text === "string"
        ) {
          return p.text.trim();
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
    return stripToolProtocolReminder(joined);
  }
  return "";
}

function extractFirstUserTextFromBody(body) {
  if (!body || typeof body !== "object") return "";

  // 1. OpenAI / Claude `body.messages`
  if (Array.isArray(body.messages)) {
    const firstUser = body.messages.find((m) => m?.role === "user");
    if (firstUser) {
      const text = extractMessageText(firstUser.content);
      if (text) return text;
    }
  }

  // 2. OpenAI Responses API `body.input`
  if (typeof body.input === "string") {
    const text = stripToolProtocolReminder(body.input);
    if (text) return text;
  } else if (Array.isArray(body.input)) {
    const userItem =
      body.input.find((item) => item?.role === "user") ||
      body.input.find((item) => !item?.role || item?.type === "input_text");
    if (userItem) {
      const text =
        extractMessageText(userItem.content) ||
        (typeof userItem.text === "string" ? stripToolProtocolReminder(userItem.text) : "");
      if (text) return text;
    }
  }

  // 3. Gemini / Antigravity `body.contents` or `body.request.contents`
  const contents = Array.isArray(body.contents)
    ? body.contents
    : Array.isArray(body.request?.contents)
      ? body.request.contents
      : null;
  if (contents) {
    const firstUser =
      contents.find((c) => !c?.role || c.role === "user") || contents[0];
    if (firstUser && Array.isArray(firstUser.parts)) {
      const joined = firstUser.parts
        .filter((p) => p && !p.thought && typeof p.text === "string")
        .map((p) => p.text.trim())
        .filter(Boolean)
        .join("\n");
      const text = stripToolProtocolReminder(joined);
      if (text) return text;
    }
  }

  return "";
}

/**
 * Derive a deterministic fallback session key from the first user turn in `body`
 * when no explicit client session header is present.
 * Independent of `system` prompts (Caveman/Ponytail/Claude top-level system) and
 * strips `[Client protocol reminder: ...]` so `chat.js` (raw body) and
 * `GeminiWebExecutor` (translated body) always compute the identical hash.
 */
export function deriveFirstTurnSessionKey(body) {
  const text = extractFirstUserTextFromBody(body);
  if (!text) return null;
  const digest = crypto
    .createHash("sha256")
    .update(text.slice(0, 500))
    .digest("hex")
    .slice(0, 20);
  return `gweb-turn1:${digest}`;
}

/**
 * Return true only when `body` represents a follow-up turn in an ongoing conversation
 * (contains at least one assistant/model/tool turn, or >= 2 user turns).
 * Single-turn requests (`messages.length <= 1` with only one user message) return false
 * so identical fresh prompts are never silently pinned to the same account via
 * `deriveFirstTurnSessionKey(body)`.
 */
export function isMultiTurnBody(body) {
  if (!body || typeof body !== "object") return false;

  // 1. OpenAI / Claude `body.messages`
  if (Array.isArray(body.messages)) {
    let userCount = 0;
    for (const m of body.messages) {
      const role = m?.role;
      if (role === "assistant" || role === "model" || role === "tool" || role === "function") {
        return true;
      }
      if (role === "user") {
        userCount += 1;
        if (userCount >= 2) return true;
      }
    }
    return false;
  }

  // 2. OpenAI Responses API `body.input`
  if (Array.isArray(body.input)) {
    let userCount = 0;
    for (const item of body.input) {
      const role = item?.role;
      if (
        role === "assistant" ||
        role === "model" ||
        role === "tool" ||
        item?.type === "function_call_output"
      ) {
        return true;
      }
      if (role === "user" || !role || item?.type === "input_text") {
        userCount += 1;
        if (userCount >= 2) return true;
      }
    }
    return false;
  }

  // 3. Gemini / Antigravity `body.contents` or `body.request.contents`
  const contents = Array.isArray(body.contents)
    ? body.contents
    : Array.isArray(body.request?.contents)
      ? body.request.contents
      : null;
  if (contents) {
    let userCount = 0;
    for (const c of contents) {
      const role = c?.role;
      if (role === "model" || role === "assistant") {
        return true;
      }
      if (!role || role === "user") {
        userCount += 1;
        if (userCount >= 2) return true;
      }
    }
    return false;
  }

  return false;
}

function pruneExpired(now = Date.now(), { persist = true } = {}) {
  const removed = [];
  for (const [key, entry] of sessions.entries()) {
    if (!entry) {
      sessions.delete(key);
      continue;
    }
    if (now - entry.updatedAt >= SESSION_TTL_MS) {
      if (entry.byConnection) {
        for (const slot of Object.values(entry.byConnection)) {
          if (slot) removed.push(slot);
        }
      }
      sessions.delete(key);
      continue;
    }
    if (entry.byConnection) {
      for (const [connKey, slot] of Object.entries(entry.byConnection)) {
        if (!slot || now - slot.updatedAt >= getSlotTtlMs(slot)) {
          if (slot) removed.push(slot);
          delete entry.byConnection[connKey];
        }
      }
      if (Object.keys(entry.byConnection).length === 0) {
        sessions.delete(key);
      }
    }
  }
  let enqueuedAny = false;
  for (const slot of removed) {
    if (maybeEnqueueRemovedSlot(slot, "expired", now)) {
      enqueuedAny = true;
    }
  }
  if (persist && (removed.length > 0 || enqueuedAny)) {
    schedulePersistToDisk();
  }
  return removed.length;
}

export function pruneExpiredSessions(now = Date.now()) {
  ensureLoadedFromDisk();
  return pruneExpired(now);
}

export function getPinnedConnectionId(sessionId, fallbackBody = null) {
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
      const slots = entry.byConnection ? Object.values(entry.byConnection) : [];
      sessions.delete(key);
      for (const slot of slots) {
        maybeEnqueueRemovedSlot(slot, "expired", now);
      }
      schedulePersistToDisk();
      continue;
    }
    if (entry.lastConnectionId) return entry.lastConnectionId;
  }
  return null;
}

export function getConversationState(
  sessionId,
  connectionId = null,
  resolvedModel = null,
  fallbackBody = null
) {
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
      const slots = entry.byConnection ? Object.values(entry.byConnection) : [];
      sessions.delete(key);
      for (const slot of slots) {
        maybeEnqueueRemovedSlot(slot, "expired", now);
      }
      schedulePersistToDisk();
      continue;
    }

    const connKey = connectionId
      ? String(connectionId)
      : entry.lastConnectionId || DEFAULT_CONN_KEY;
    const slot = entry.byConnection?.[connKey];
    if (!slot) continue;

    if (now - slot.updatedAt >= getSlotTtlMs(slot)) {
      delete entry.byConnection[connKey];
      if (Object.keys(entry.byConnection).length === 0) {
        sessions.delete(key);
      }
      maybeEnqueueRemovedSlot(slot, "expired", now);
      schedulePersistToDisk();
      continue;
    }

    // Do not reuse conversation IDs across different Google accounts
    if (connectionId && slot.connectionId && slot.connectionId !== connectionId) {
      continue;
    }

    // Do not reuse conversation IDs if the canonical model family changed (avoids BardErrorInfo 1050)
    if (resolvedModel && slot.model) {
      const wantedModel = normalizeModelForContinuity(resolvedModel);
      const savedModel = normalizeModelForContinuity(slot.model);
      if (wantedModel && savedModel && wantedModel !== savedModel) {
        continue;
      }
    }

    if (!slot.cid || !slot.rid || !slot.rcid) continue;

    // Touch LRU order
    sessions.delete(key);
    entry.updatedAt = now;
    slot.updatedAt = now;
    sessions.set(key, entry);

    return {
      cid: slot.cid,
      rid: slot.rid,
      rcid: slot.rcid,
      model: slot.model,
      turnIndex: slot.turnIndex || 1,
      isExplicitSession: Boolean(slot.isExplicitSession),
      authUser: slot.authUser || null,
      connectionId: slot.connectionId,
      sentNonSystemCount: Number.isInteger(slot.sentNonSystemCount) ? slot.sentNonSystemCount : 0,
      sentNonSystemHash: slot.sentNonSystemHash || null,
      sentSkeletonHash: slot.sentSkeletonHash || null,
      systemHash: slot.systemHash || null,
      toolsHash: slot.toolsHash || null,
      toolNonce: slot.toolNonce || null,
      answeredModelId: slot.answeredModelId || null,
      answeredModelName: slot.answeredModelName || null,
    };
  }

  return null;
}

export function saveConversationState(
  sessionId,
  {
    connectionId = null,
    cid,
    rid = "",
    rcid = "",
    model = "",
    turnIndex = 1,
    isExplicitSession = false,
    authUser = null,
    sentNonSystemCount = 0,
    sentNonSystemHash = null,
    sentSkeletonHash = null,
    systemHash = null,
    toolsHash = null,
    toolNonce = null,
    answeredModelId = null,
    answeredModelName = null,
    fallbackBody = null,
  } = {}
) {
  ensureLoadedFromDisk();
  const primaryKey = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null;
  const fallbackKey = fallbackBody ? deriveFirstTurnSessionKey(fallbackBody) : null;
  const keys = [...new Set([primaryKey, fallbackKey].filter(Boolean))];
  if (keys.length === 0 || !cid) return null;

  const now = Date.now();
  const evictedSessionSlots = [];
  if (sessions.size >= MAX_SESSIONS) {
    pruneExpired(now, { persist: false });
    while (sessions.size >= MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (!oldestKey) break;
      const oldestEntry = sessions.get(oldestKey);
      if (oldestEntry?.byConnection) {
        for (const oldSlot of Object.values(oldestEntry.byConnection)) {
          if (oldSlot) evictedSessionSlots.push(oldSlot);
        }
      }
      sessions.delete(oldestKey);
    }
  }

  const connKey = connectionId ? String(connectionId) : DEFAULT_CONN_KEY;
  const record = {
    connectionId: connectionId || null,
    cid: String(cid),
    rid: String(rid || ""),
    rcid: String(rcid || ""),
    model: String(model || ""),
    turnIndex: Number.isInteger(turnIndex) && turnIndex > 0 ? turnIndex : 1,
    isExplicitSession: Boolean(isExplicitSession),
    authUser: normalizeAuthUser(authUser),
    sentNonSystemCount:
      Number.isInteger(sentNonSystemCount) && sentNonSystemCount >= 0 ? sentNonSystemCount : 0,
    sentNonSystemHash: sentNonSystemHash || null,
    sentSkeletonHash: sentSkeletonHash || null,
    systemHash: systemHash || null,
    toolsHash: toolsHash || null,
    toolNonce: toolNonce || null,
    answeredModelId: answeredModelId || null,
    answeredModelName: answeredModelName || null,
    updatedAt: now,
  };

  const supersededSlots = [];
  const evictedConnSlots = [];

  for (const key of keys) {
    const existing = sessions.get(key);
    const isFreshExisting = existing && now - existing.updatedAt < SESSION_TTL_MS;
    const byConnection = isFreshExisting && existing.byConnection ? { ...existing.byConnection } : {};
    const prevSlot = byConnection[connKey];
    if (prevSlot?.cid && prevSlot.cid !== record.cid) {
      supersededSlots.push(prevSlot);
    }
    byConnection[connKey] = { ...record };

    const slotKeys = Object.keys(byConnection);
    if (slotKeys.length > MAX_CONNECTIONS_PER_SESSION) {
      slotKeys
        .sort((a, b) => (byConnection[a]?.updatedAt || 0) - (byConnection[b]?.updatedAt || 0))
        .slice(0, slotKeys.length - MAX_CONNECTIONS_PER_SESSION)
        .forEach((oldSlotKey) => {
          if (byConnection[oldSlotKey]) {
            evictedConnSlots.push(byConnection[oldSlotKey]);
          }
          delete byConnection[oldSlotKey];
        });
    }

    const nextEntry = {
      lastConnectionId: connectionId || (isFreshExisting ? existing.lastConnectionId : null) || null,
      byConnection,
      updatedAt: now,
    };

    if (sessions.has(key)) {
      sessions.delete(key);
    }
    sessions.set(key, nextEntry);
  }

  for (const slot of supersededSlots) {
    maybeEnqueueRemovedSlot(slot, "superseded", now);
  }
  for (const slot of evictedConnSlots) {
    maybeEnqueueRemovedSlot(slot, "lru_evicted", now);
  }
  for (const slot of evictedSessionSlots) {
    maybeEnqueueRemovedSlot(slot, "lru_evicted", now);
  }

  schedulePersistToDisk();
  return record;
}

export function clearConnectionConversationState(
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
  const removedSlots = [];
  for (const key of candidates) {
    const entry = sessions.get(key);
    if (!entry || !entry.byConnection) continue;
    if (connKey in entry.byConnection) {
      if (entry.byConnection[connKey]) {
        removedSlots.push(entry.byConnection[connKey]);
      }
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
  const now = Date.now();
  for (const slot of removedSlots) {
    maybeEnqueueRemovedSlot(slot, "cleared", now);
  }
  if (mutated) {
    schedulePersistToDisk();
  }
}

export function clearConversationState(sessionId) {
  if (!sessionId) return;
  ensureLoadedFromDisk();
  const existing = sessions.get(sessionId);
  if (sessions.delete(sessionId)) {
    const now = Date.now();
    if (existing?.byConnection) {
      for (const slot of Object.values(existing.byConnection)) {
        maybeEnqueueRemovedSlot(slot, "cleared", now);
      }
    }
    schedulePersistToDisk();
  }
}

export function enqueuePendingDelete({
  cid,
  connectionId = null,
  authUser = null,
  reason = "stale",
} = {}) {
  ensureLoadedFromDisk();
  const record = enqueuePendingDeleteInternal({ cid, connectionId, authUser, reason });
  if (record) {
    schedulePersistToDisk();
  }
  return record ? { ...record } : null;
}

export function peekPendingDeletes(limit = 20) {
  ensureLoadedFromDisk();
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 20;
  return Array.from(pendingDeletes.values())
    .sort((a, b) => (a.enqueuedAt || 0) - (b.enqueuedAt || 0))
    .slice(0, max)
    .map((item) => ({ ...item }));
}

export function claimPendingDeletes(limit = 5) {
  ensureLoadedFromDisk();
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 5;
  const available = Array.from(pendingDeletes.values())
    .filter((item) => !inFlightDeletes.has(item.cid))
    .sort((a, b) => (a.enqueuedAt || 0) - (b.enqueuedAt || 0))
    .slice(0, max);

  for (const item of available) {
    inFlightDeletes.add(item.cid);
  }
  return available.map((item) => ({ ...item }));
}

export function releasePendingDelete(cid) {
  const cleanCid = typeof cid === "string" ? cid.trim() : "";
  if (!cleanCid) return false;
  return inFlightDeletes.delete(cleanCid);
}

export function completePendingDelete(cid) {
  ensureLoadedFromDisk();
  const cleanCid = typeof cid === "string" ? cid.trim() : "";
  if (!cleanCid) return false;
  inFlightDeletes.delete(cleanCid);
  const removed = pendingDeletes.delete(cleanCid);
  if (removed) {
    schedulePersistToDisk();
  }
  return removed;
}

export function failPendingDelete(cid, { maxAttempts = 3, permanent = false } = {}) {
  ensureLoadedFromDisk();
  const cleanCid = typeof cid === "string" ? cid.trim() : "";
  if (!cleanCid) return { removed: false, attempts: 0 };
  inFlightDeletes.delete(cleanCid);

  const item = pendingDeletes.get(cleanCid);
  if (!item) return { removed: false, attempts: 0 };

  item.attempts = (Number.isInteger(item.attempts) ? item.attempts : 0) + 1;
  const limit = Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : 3;
  if (permanent || item.attempts >= limit) {
    pendingDeletes.delete(cleanCid);
    schedulePersistToDisk();
    return { removed: true, attempts: item.attempts };
  }

  schedulePersistToDisk();
  return { removed: false, attempts: item.attempts };
}

export function collectTrackedConversationHandles({
  mode = "idle",
  connectionId = null,
  now = Date.now(),
} = {}) {
  ensureLoadedFromDisk();
  const byCid = new Map();
  const filterConn = typeof connectionId === "string" && connectionId.trim() ? connectionId.trim() : null;

  for (const [sessionKey, entry] of sessions.entries()) {
    if (!entry?.byConnection) continue;
    for (const slot of Object.values(entry.byConnection)) {
      if (!slot?.cid || !VALID_CID_RE.test(slot.cid)) continue;
      if (filterConn && slot.connectionId !== filterConn) continue;

      const isIdle =
        now - (entry.updatedAt || 0) >= SESSION_TTL_MS ||
        now - (slot.updatedAt || 0) >= getSlotTtlMs(slot);
      if (mode !== "all" && !isIdle) continue;

      const existing = byCid.get(slot.cid);
      if (existing) {
        if (!existing.sessionKeys.includes(sessionKey)) {
          existing.sessionKeys.push(sessionKey);
        }
        continue;
      }
      byCid.set(slot.cid, {
        cid: slot.cid,
        connectionId: slot.connectionId || null,
        authUser: slot.authUser || null,
        turnIndex: slot.turnIndex || 1,
        isExplicitSession: Boolean(slot.isExplicitSession),
        updatedAt: slot.updatedAt || entry.updatedAt || now,
        source: isIdle ? "idle_slot" : "active_slot",
        sessionKeys: [sessionKey],
      });
    }
  }

  for (const item of pendingDeletes.values()) {
    if (!item?.cid || !VALID_CID_RE.test(item.cid)) continue;
    if (filterConn && item.connectionId !== filterConn) continue;
    if (!byCid.has(item.cid)) {
      byCid.set(item.cid, {
        cid: item.cid,
        connectionId: item.connectionId || null,
        authUser: item.authUser || null,
        turnIndex: 1,
        isExplicitSession: false,
        updatedAt: item.enqueuedAt || now,
        source: "pending_delete",
        reason: item.reason || "stale",
        sessionKeys: [],
      });
    }
  }

  return Array.from(byCid.values());
}

export function removeTrackedConversationCid(cid, connectionId = null) {
  ensureLoadedFromDisk();
  const cleanCid = typeof cid === "string" ? cid.trim() : "";
  if (!cleanCid) return 0;

  const filterConn = typeof connectionId === "string" && connectionId.trim() ? connectionId.trim() : null;
  let removedCount = 0;

  for (const [key, entry] of sessions.entries()) {
    if (!entry?.byConnection) continue;
    let entryChanged = false;
    for (const [connKey, slot] of Object.entries(entry.byConnection)) {
      if (slot?.cid === cleanCid && (!filterConn || slot.connectionId === filterConn)) {
        delete entry.byConnection[connKey];
        removedCount += 1;
        entryChanged = true;
      }
    }
    if (entryChanged) {
      const remaining = Object.values(entry.byConnection);
      if (remaining.length === 0) {
        sessions.delete(key);
      }
    }
  }

  inFlightDeletes.delete(cleanCid);
  const deletedPending = pendingDeletes.delete(cleanCid);

  if (removedCount > 0 || deletedPending) {
    schedulePersistToDisk();
  }
  return removedCount;
}

export function clearPendingDeletesForTests() {
  pendingDeletes.clear();
  inFlightDeletes.clear();
}

export function resetSessionStoreForTests() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  sessions.clear();
  pendingDeletes.clear();
  inFlightDeletes.clear();
  loadedFromDisk = false;
}
