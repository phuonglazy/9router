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
const MAX_SESSIONS = 2000;
const MAX_CONNECTIONS_PER_SESSION = 16;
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

function sanitizePersistedSlot(rawSlot, now) {
  if (!rawSlot || typeof rawSlot !== "object") return null;
  const cid = typeof rawSlot.cid === "string" ? rawSlot.cid.trim() : "";
  const rid = typeof rawSlot.rid === "string" ? rawSlot.rid.trim() : "";
  const rcid = typeof rawSlot.rcid === "string" ? rawSlot.rcid.trim() : "";
  if (!cid || !rid || !rcid) return null;
  const updatedAt = Number.isFinite(rawSlot.updatedAt) ? Number(rawSlot.updatedAt) : 0;
  if (updatedAt <= 0 || now - updatedAt >= SESSION_TTL_MS) return null;

  return {
    connectionId: typeof rawSlot.connectionId === "string" && rawSlot.connectionId ? rawSlot.connectionId : null,
    cid,
    rid,
    rcid,
    model: typeof rawSlot.model === "string" ? rawSlot.model : "",
    turnIndex: Number.isInteger(rawSlot.turnIndex) && rawSlot.turnIndex > 0 ? rawSlot.turnIndex : 1,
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

function pruneExpired(now = Date.now()) {
  for (const [key, entry] of sessions.entries()) {
    if (now - entry.updatedAt >= SESSION_TTL_MS) {
      sessions.delete(key);
    }
  }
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
      sessions.delete(key);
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
    cid: String(cid),
    rid: String(rid || ""),
    rcid: String(rcid || ""),
    model: String(model || ""),
    turnIndex: Number.isInteger(turnIndex) && turnIndex > 0 ? turnIndex : 1,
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

  for (const key of keys) {
    const existing = sessions.get(key);
    const isFreshExisting = existing && now - existing.updatedAt < SESSION_TTL_MS;
    const byConnection = isFreshExisting && existing.byConnection ? { ...existing.byConnection } : {};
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
      lastConnectionId: connectionId || (isFreshExisting ? existing.lastConnectionId : null) || null,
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

export function clearConversationState(sessionId) {
  if (!sessionId) return;
  ensureLoadedFromDisk();
  if (sessions.delete(sessionId)) {
    schedulePersistToDisk();
  }
}

export function resetSessionStoreForTests() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  sessions.clear();
  loadedFromDisk = false;
}
