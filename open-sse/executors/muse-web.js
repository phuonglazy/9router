// MuseWebExecutor — muse.ai Hatch (muse.ai) full session provider
//
// Upgraded with full Muse2Api + GeminiWeb parity:
// - Full OpenAI/Claude/Responses tool calling (`<tool>{...}</tool>` + `_nonce` + 1x Auto-Repair)
// - Multimodal attachments (images, PDFs, code/text documents) with SSRF guard & delta dedupe
// - Session Continuity + Warm Tab Pool (`https://muse.ai/thread/<id>`) + Resilient Delta-Sync
// - Smart Handoff (`compactHandoffMessages` + `buildActiveTaskAnchor`) & Periodic Goal Anchor
// - Real token estimation (`estimateGeminiWebTokens`, `skipContextBuffer: true`)
// - Diagnostic headers (`x-9router-muse-session-mode`, `x-9router-muse-thread-id`, `x-9router-muse-tool-repaired`)
// - 100% backward compatible `_openThreadPage` and `generateMedia` (image/video)

import crypto, { createHash } from "node:crypto";
import { normalizeCookieHeaderInput } from "../utils/webCookieAuth.js";
import { BaseExecutor } from "./base.js";
import { SSE_DONE, SSE_HEADERS_NO_BUFFER } from "../utils/sseConstants.js";
import {
  isMissingBrowserExecutable,
  resolveSystemChromeExecutable,
} from "./browserExecutableCheck.js";
import {
  acquireBrowserContext,
  releaseBrowserContext,
  touchBrowserContext,
} from "../services/browserPool.js";
import {
  getToolNonce,
  hasMalformedToolBlock,
  parseToolCallsFromText,
  prepareToolMessages,
  setToolNonce,
} from "../translator/webTools.js";
import { buildToolModeResponse } from "./chatgptWebTools.js";
import { estimateGeminiWebTokens, PERIODIC_ANCHOR_INTERVAL } from "./gemini-web.js";
import {
  buildActiveTaskAnchor,
  compactHandoffMessages,
  extractSessionGoalSummary,
} from "./gemini-web/contextOptimizer.js";
import { inferMimeTypeFromName } from "./gemini-web/protobuf.js";
import {
  extractAttachmentsFromMessages,
  fetchRemoteAttachment,
} from "./gemini-web/webChannel.js";
import {
  isMuseThreadUrl,
  MuseWebAuthError,
  MuseWebQuotaError,
  MuseWebTimeoutError,
  MuseWebUpstreamError,
  NEW_THREAD_URL,
  parseCookiePairs,
  renewSession,
  toMuseCookies,
} from "./muse-web/session.js";
import {
  buildMuseDeltaPrompt,
  buildMusePrompt,
  buildMuseToolPrompt,
  extractMuseMessageText,
} from "./muse-web/prompt.js";
import {
  applyShellEncoding,
  hasUsableToolCall,
  looksLikeRefusedPlan,
  parseShellToolCalls,
  selectShellTool,
} from "./muse-web/shellToolCalls.js";
import {
  clearMuseConnectionConversationState,
  computeConversationSkeletonFingerprint,
  computeMessagesFingerprint,
  computeSystemFingerprint,
  computeToolsFingerprint,
  getMuseConversationState,
  getNonSystemMessages,
  isMultiTurnBody,
  saveMuseConversationState,
} from "./muse-web/sessionStore.js";
import { ensureMuseCleanupSweeperStarted } from "./muse-web/sessionCleanup.js";
import {
  acquireAccountLease,
  acquireMuseTab,
  evaluateWithTimeout,
  isAccountBusy,
  isMuseDeltaCooldownActive,
  isThreadOpenInWarmTab,
  MuseWebLeaseTimeoutError,
  recordMuseDeltaStall,
  recordMuseDeltaSuccess,
  releaseMuseTab,
  resolveMuseAccountKey,
  withBoundedTimeout,
} from "./muse-web/tabPool.js";
import * as dom from "./muse-web/dom.js";

export { isMissingBrowserExecutable } from "./browserExecutableCheck.js";

// ─── Constants ──────────────────────────────────────────────────────────────

const DEFAULT_MODEL_ID = "muse-chat";

const PAGE_READY_TIMEOUT_MS = 45000;
const POLL_INTERVAL_MS = 300;
const STABLE_POLLS_DONE = 4;
const STABLE_POLLS_FORCE = 150;
const STALL_AFTER_MS = 30000;
const FIRST_TOKEN_TIMEOUT_MS = 45000;
const CHAT_TIMEOUT_MS = 300000;
const THREAD_URL_SETTLE_MS = 1200;
const SSE_KEEPALIVE_INTERVAL_MS = 10000;
const SSE_KEEPALIVE_COMMENT = ": muse-keepalive\n\n";
const MAX_CONSECUTIVE_EVAL_ERRORS = 8;
const MAX_CONSECUTIVE_EVAL_TIMEOUTS = 3;
const DEFAULT_EVAL_TIMEOUT_MS = 10000;

const MEDIA_GRACE = { video: 90000, image: 8000 };
const OVERRUN_FACTOR = 2.5;
const MEDIA_POLL_MS = 600;
const IMAGE_TIMEOUT_MS = 240000;
const VIDEO_TIMEOUT_MS = 600000;
const MAX_CHAT_ATTACHMENTS = 8;

const MASKED_LOG_HEADERS = {
  Cookie: "[REDACTED]",
};

const sleep = (ms) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      signal?.removeEventListener?.("abort", done);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener?.("abort", done, { once: true });
  });
}

export function findTailAlignedDelta(emitted, text, last = null) {
  if (!emitted) return { delta: text, nextEmitted: text };
  if (text.startsWith(emitted)) {
    return { delta: text.slice(emitted.length), nextEmitted: text };
  }

  // Exact suffix anchor of `emitted` (never uses an unverified skip offset):
  // locates where our last emitted suffix lands inside re-rendered `text`.
  for (const anchorLen of [48, 32, 24, 16, 10]) {
    if (emitted.length < anchorLen) continue;
    const anchor = emitted.slice(-anchorLen);
    const idx = text.lastIndexOf(anchor);
    if (idx !== -1) {
      const alignedEnd = idx + anchorLen;
      return {
        delta: alignedEnd < text.length ? text.slice(alignedEnd) : "",
        nextEmitted: text,
      };
    }
  }

  // Whitespace-tolerant anchor fallback for Markdown/DOM whitespace normalization.
  const norm = (s) => s.replace(/\s+/g, " ").trim();
  const normEmitted = norm(emitted);
  if (normEmitted.length >= 8) {
    const tailNorm = normEmitted.slice(-Math.min(normEmitted.length, 24));
    let stripped = "";
    const idxMap = [];
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (/\s/.test(ch)) {
        if (stripped.length > 0 && stripped[stripped.length - 1] !== " ") {
          stripped += " ";
          idxMap.push(i);
        }
      } else {
        stripped += ch;
        idxMap.push(i);
      }
    }
    const nIdx = stripped.lastIndexOf(tailNorm);
    if (nIdx !== -1) {
      const endNormPos = nIdx + tailNorm.length;
      const rawEnd = endNormPos < idxMap.length ? idxMap[endNormPos] : text.length;
      return {
        delta: rawEnd < text.length ? text.slice(rawEnd) : "",
        nextEmitted: text,
      };
    }
  }

  if (last !== null && text.startsWith(last) && text.length > last.length) {
    return { delta: text.slice(last.length), nextEmitted: text };
  }

  // Short-burst recovery when draft prose was revised early: snap forward to
  // whitespace so the stream never splices into the middle of a new word.
  if (last !== null && text.length > last.length && text.length > emitted.length) {
    let pos = Math.max(emitted.length, last.length);
    while (pos < text.length && !/\s/.test(text[pos])) {
      pos += 1;
    }
    while (pos < text.length && /\s/.test(text[pos])) {
      pos += 1;
    }
    if (pos < text.length) {
      return { delta: text.slice(pos), nextEmitted: text };
    }
  }

  return { delta: "", nextEmitted: emitted };
}

function isClosedTargetError(err) {
  const msg = String(err?.message || "").toLowerCase();
  return (
    msg.includes("target page, context or browser has been closed") ||
    msg.includes("target closed") ||
    msg.includes("page closed") ||
    msg.includes("browser has been closed") ||
    msg.includes("context has been closed") ||
    msg.includes("session closed")
  );
}

function createSafeSseWriter(controller, encoder) {
  let closed = false;
  let keepaliveTimer = null;

  const stopKeepalive = () => {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  };

  const enqueue = (rawText) => {
    if (closed) return false;
    try {
      controller.enqueue(encoder.encode(rawText));
      return true;
    } catch {
      closed = true;
      stopKeepalive();
      return false;
    }
  };

  const startKeepalive = (intervalMs = SSE_KEEPALIVE_INTERVAL_MS) => {
    stopKeepalive();
    const delay = Number(intervalMs);
    if (!Number.isFinite(delay) || delay <= 0) return;
    keepaliveTimer = setInterval(() => {
      enqueue(SSE_KEEPALIVE_COMMENT);
    }, delay);
    keepaliveTimer.unref?.();
  };

  const close = () => {
    stopKeepalive();
    if (closed) return;
    closed = true;
    try {
      controller.close();
    } catch {
      /* stream already closed or cancelled */
    }
  };

  return {
    enqueue,
    startKeepalive,
    stopKeepalive,
    close,
  };
}

const museCleanupAccounts = new Map();

export async function resolveMuseCleanupConnection(targetConnectionId, handle = null) {
  const lookupKey = targetConnectionId || "__default__";
  const entry =
    museCleanupAccounts.get(lookupKey) ||
    (!targetConnectionId ? museCleanupAccounts.values().next().value || null : null);
  if (!entry || !entry.cookieHeader) return { missing: true };
  if (
    isAccountBusy(entry.accountKey) ||
    isThreadOpenInWarmTab(entry.accountKey, handle?.sessionId)
  ) {
    return { defer: true };
  }
  try {
    const { default: WebSocketCtor } = await import("ws");
    return { cookieHeader: entry.cookieHeader, WebSocketCtor };
  } catch {
    return { missing: true, reason: "ws_unavailable" };
  }
}

export function resetMuseCleanupRegistryForTests() {
  museCleanupAccounts.clear();
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function formatChatCompletion(content, model, finishReason = "stop", usage = null) {
  const resolvedUsage = usage || estimateGeminiWebTokens("", content);
  return {
    id: `chatcmpl-muw-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: content ?? "" },
        finish_reason: finishReason,
        logprobs: null,
      },
    ],
    usage: resolvedUsage,
  };
}

function formatStreamChunk(
  content,
  model,
  finishReason = null,
  chunkId = null,
  created = null,
  usage = undefined
) {
  return {
    id: chunkId || `chatcmpl-muw-${Date.now()}`,
    object: "chat.completion.chunk",
    created: created || Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  };
}

function errorResponse(status, error, extraHeaders = {}) {
  const payload =
    typeof error === "string"
      ? { error: { message: error, code: status } }
      : { error };
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

export function resolveMuseCookie(credentials) {
  const direct =
    String(credentials?.apiKey ?? "").trim() || String(credentials?.cookie ?? "").trim();
  const providerSpecificData = credentials?.providerSpecificData;
  const fallback =
    providerSpecificData &&
    typeof providerSpecificData === "object" &&
    !Array.isArray(providerSpecificData)
      ? String(providerSpecificData.cookie ?? "").trim()
      : "";
  try {
    return normalizeCookieHeaderInput(direct || fallback);
  } catch (error) {
    throw new MuseWebAuthError(error.message);
  }
}

/** Map a flow error to the HTTP status the fallback layer should see. */
function statusForError(error) {
  if (error instanceof MuseWebAuthError) return 401;
  if (error instanceof MuseWebQuotaError) return 429;
  if (error instanceof MuseWebLeaseTimeoutError) return 503;
  if (error instanceof MuseWebTimeoutError) return 504;
  if (error instanceof MuseWebUpstreamError) return 502;
  if (error?.name === "AbortError" || /aborted/i.test(error?.message || "")) return 499;
  return 500;
}

function extractThreadId(threadUrl) {
  if (!isMuseThreadUrl(threadUrl)) return "";
  try {
    const parsed = new URL(threadUrl);
    const match = /^\/thread\/([^/?#]+)\/?$/.exec(parsed.pathname);
    return match ? decodeURIComponent(match[1]).trim().slice(0, 64) : "";
  } catch {
    return "";
  }
}

function sanitizeMuseHeader(val) {
  return String(val || "")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 120);
}

function buildMuseDiagnosticHeaders(sessionMode, threadUrl = "", toolRepaired = false) {
  const headers = {
    "x-9router-muse-session-mode": sanitizeMuseHeader(sessionMode),
  };
  const threadId = sanitizeMuseHeader(extractThreadId(threadUrl));
  if (threadId) {
    headers["x-9router-muse-thread-id"] = threadId;
  }
  if (toolRepaired) {
    headers["x-9router-muse-tool-repaired"] = "1";
  }
  return headers;
}

function buildDefaultAttachmentPrompt(attachments) {
  const allImages = attachments.every((att) => {
    const mime = String(att?.mimeType || "").toLowerCase();
    const url = String(att?.url || "").toLowerCase();
    return mime.startsWith("image/") || url.startsWith("data:image/");
  });
  return allImages ? "Describe this image." : "Analyze the attached file(s).";
}

async function waitForThreadReady(
  page,
  timeoutMs = PAGE_READY_TIMEOUT_MS,
  signal = undefined,
  { evalTimeoutMs = DEFAULT_EVAL_TIMEOUT_MS } = {}
) {
  const deadline = Date.now() + timeoutMs;
  let state = {};
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Request aborted", "AbortError");
    }
    try {
      state = (await evaluateWithTimeout(page, dom.PAGE_STATE, { timeoutMs: evalTimeoutMs, signal })) || {};
      if (state.ready) return state;
    } catch (err) {
      if (signal?.aborted) throw err;
      /* page navigating — poll again */
    }
    await sleepAbortable(200, signal);
  }
  const head = (state.head || "").toLowerCase();
  if (dom.LOGIN_HINTS.some((h) => head.includes(h))) {
    throw new MuseWebAuthError("muse.ai redirected to login; cookies are no longer valid");
  }
  throw new MuseWebTimeoutError("muse.ai page did not become ready");
}

async function readChatState(
  page,
  localRequestId = null,
  { signal = undefined, evalTimeoutMs = DEFAULT_EVAL_TIMEOUT_MS } = {}
) {
  const script = localRequestId ? dom.readChatStateScript(localRequestId) : dom.CHAT_STATE;
  const state = (await evaluateWithTimeout(page, script, { timeoutMs: evalTimeoutMs, signal })) || {};
  if (state.rateLimited) {
    throw new MuseWebQuotaError(
      `muse.ai reports the account is out of quota: ${state.rateLimitText || "rate limit reached"}`
    );
  }
  return state;
}

async function denyApprovals(page, signal = undefined, evalTimeoutMs = DEFAULT_EVAL_TIMEOUT_MS) {
  await evaluateWithTimeout(page, dom.DENY_APPROVALS, { timeoutMs: evalTimeoutMs, signal });
}

async function sendPrompt(
  page,
  prompt,
  { signal = undefined, evalTimeoutMs = DEFAULT_EVAL_TIMEOUT_MS } = {}
) {
  // A reused warm tab can still be finishing the previous reply (Send replaced by
  // Stop) or holding a leftover draft, both of which make the click a no-op.
  const deadlineFill = Date.now() + 15000;
  while (Date.now() < deadlineFill) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Request aborted", "AbortError");
    }
    const state =
      (await evaluateWithTimeout(page, dom.COMPOSER_STATE, { timeoutMs: evalTimeoutMs, signal }).catch(
        () => null
      )) || {};
    // Unknown page shape: proceed with the plain fill/click path.
    if (typeof state.hasInput !== "boolean") break;
    if (state.hasInput && !state.generating) {
      if (typeof state.value === "string" && state.value.trim()) {
        await evaluateWithTimeout(page, dom.fillInputScript(""), {
          timeoutMs: evalTimeoutMs,
          signal,
        }).catch(() => null);
      }
      break;
    }
    await sleepAbortable(150, signal);
  }

  const res = await evaluateWithTimeout(page, dom.fillInputScript(prompt), {
    timeoutMs: evalTimeoutMs,
    signal,
  });
  if (!res?.ok) throw new MuseWebUpstreamError(`cannot fill muse.ai chat input: ${res?.err}`);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Request aborted", "AbortError");
    }
    if ((await evaluateWithTimeout(page, dom.CLICK_SEND, { timeoutMs: evalTimeoutMs, signal })) === "clicked") {
      return;
    }
    await sleepAbortable(100, signal);
  }
  await withBoundedTimeout(
    () => page.keyboard.press("Enter"),
    5000,
    "muse.ai keyboard.press(Enter) timed out",
    { signal }
  );
  await sleepAbortable(500, signal);
  if (!(await evaluateWithTimeout(page, dom.INPUT_EMPTY, { timeoutMs: evalTimeoutMs, signal }))) {
    throw new MuseWebUpstreamError("send button not found and Enter did not submit");
  }
}

function defaultExtensionForMime(mimeType) {
  const clean = String(mimeType || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const map = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "application/pdf": "pdf",
    "text/plain": "txt",
    "text/markdown": "md",
    "text/csv": "csv",
    "application/json": "json",
    "text/javascript": "js",
    "text/x-python": "py",
  };
  if (map[clean]) return map[clean];
  const sub = clean.split("/")[1] || "bin";
  return sub.replace(/\+.*$/, "").replace(/[^a-z0-9]/g, "").slice(0, 8) || "bin";
}

async function resolveMuseAttachment(att, index, signal) {
  if (!att || typeof att !== "object") return null;

  if (Buffer.isBuffer(att.bytes) || att.bytes instanceof Uint8Array) {
    const buf = Buffer.from(att.bytes);
    const mime =
      att.mimeType ||
      (att.name ? inferMimeTypeFromName(att.name, "text/plain") : "application/octet-stream");
    const ext = defaultExtensionForMime(mime);
    const name = att.name || `attachment_${index}.${ext}`;
    const b64 = buf.toString("base64");
    const hash = createHash("sha256").update(buf).digest("hex").slice(0, 16);
    return { b64, mime, name, hash };
  }

  const rawUrl = String(att.url || "").trim();
  if (!rawUrl) return null;

  const dataMatch = /^data:([^;,]+)(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(rawUrl);
  if (dataMatch) {
    const rawMime = dataMatch[1].trim().toLowerCase();
    const mime =
      rawMime === "application/octet-stream" && att.name
        ? inferMimeTypeFromName(att.name, rawMime)
        : att.mimeType || rawMime || "application/octet-stream";
    const ext = defaultExtensionForMime(mime);
    const name = att.name || `attachment_${index}.${ext}`;
    const b64 = dataMatch[2].replace(/\s+/g, "");
    const hash = createHash("sha256").update(b64).digest("hex").slice(0, 16);
    return { b64, mime, name, hash };
  }

  if (/^https?:\/\//i.test(rawUrl)) {
    const fetched = await fetchRemoteAttachment(rawUrl, { signal });
    if (!fetched?.bytes) return null;
    const mime = att.mimeType || fetched.mimeType || "application/octet-stream";
    const ext = defaultExtensionForMime(mime);
    const name = att.name || fetched.name || `attachment_${index}.${ext}`;
    const b64 = Buffer.from(fetched.bytes).toString("base64");
    const hash = createHash("sha256").update(fetched.bytes).digest("hex").slice(0, 16);
    return { b64, mime, name, hash };
  }

  return null;
}

async function attachMuseFiles(
  page,
  attachments,
  { existingHashes = [], deduplicate = false, settleMs = 600, signal } = {}
) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { attachedCount: 0, uploadedHashes: [...existingHashes] };
  }

  const known = new Set(existingHashes);
  const nextHashes = [...existingHashes];
  let attached = 0;
  let failed = 0;
  let attempted = 0;

  for (const [idx, att] of attachments.slice(0, MAX_CHAT_ATTACHMENTS).entries()) {
    const resolved = await resolveMuseAttachment(att, idx + 1, signal).catch(() => null);
    if (!resolved) {
      attempted++;
      failed++;
      continue;
    }
    if (deduplicate && known.has(resolved.hash)) {
      continue;
    }
    attempted++;
    const res = await page.evaluate(
      dom.attachFileScript(resolved.b64, resolved.mime, resolved.name)
    );
    if (!res?.ok) {
      throw new MuseWebUpstreamError(`failed to attach file "${resolved.name}": ${res?.err}`);
    }
    known.add(resolved.hash);
    nextHashes.push(resolved.hash);
    attached++;
  }

  if (attempted > 0 && !attached && failed > 0) {
    throw new MuseWebUpstreamError(
      `could not download or resolve any input attachment (${failed} failed)`
    );
  }
  if (attached > 0 && settleMs > 0) {
    await sleep(settleMs);
  }
  return { attachedCount: attached, uploadedHashes: nextHashes.slice(-32) };
}

async function resolveImageRef(ref, signal = undefined) {
  const dataUri = String(ref).match(/^data:(image\/[^;]+);base64,(.+)$/);
  if (dataUri) return { b64: dataUri[2], mime: dataUri[1] };
  if (/^https?:/i.test(ref)) {
    const controller = new AbortController();
    const onParent = () => controller.abort(signal?.reason);
    signal?.addEventListener?.("abort", onParent, { once: true });
    const timer = setTimeout(() => {
      controller.abort(new MuseWebTimeoutError("muse.ai image download timed out"));
    }, 30000);
    timer.unref?.();
    let r;
    try {
      r = await fetch(ref, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
          Accept: "image/*",
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onParent);
    }
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    const mime = (r.headers.get("content-type") || "").split(";")[0].trim() || "image/png";
    if (!mime.startsWith("image/")) return null;
    return { b64: buf.toString("base64"), mime };
  }
  return null;
}

async function attachImages(page, images, signal = undefined) {
  if (!images?.length) return 0;
  let attached = 0;
  let failed = 0;
  for (const [idx, ref] of images.slice(0, MAX_CHAT_ATTACHMENTS).entries()) {
    const img = await resolveImageRef(ref, signal).catch(() => null);
    if (!img) {
      failed++;
      continue;
    }
    const ext = (img.mime.split("/")[1] || "png").replace("jpeg", "jpg");
    const res = await page.evaluate(dom.attachFileScript(img.b64, img.mime, `input_${idx}.${ext}`));
    if (!res?.ok) throw new MuseWebUpstreamError(`failed to attach image: ${res?.err}`);
    attached++;
  }
  if (!attached && failed > 0) {
    throw new MuseWebUpstreamError(
      `could not download any input image (${failed} failed — check the URLs)`
    );
  }
  if (attached) await sleep(1000);
  return attached;
}

/**
 * Poll the agent bubble with provenance awareness (`localRequestId` / `replyKeys` / `replyVersions`).
 * - When `hasTools === true`: buffers until `!st.generating && stable >= STABLE_POLLS_DONE`
 *   (or `STABLE_POLLS_FORCE`) so DOM code-block re-renders never corrupt `<tool>` JSON.
 * - When `hasTools === false` and `onDelta` is provided: streams monotonic text deltas
 *   (`text.startsWith(emitted)`).
 */
async function pollChat({
  page,
  base,
  tab = null,
  hasTools = false,
  localRequestId = null,
  staleAssistantText = "",
  signal,
  onDelta,
  pollIntervalMs = POLL_INTERVAL_MS,
  firstTokenTimeoutMs = FIRST_TOKEN_TIMEOUT_MS,
  chatTimeoutMs = CHAT_TIMEOUT_MS,
  stallAfterMs = STALL_AFTER_MS,
  stablePollsForce = STABLE_POLLS_FORCE,
  evalTimeoutMs = DEFAULT_EVAL_TIMEOUT_MS,
}) {
  const baseCount = base.agentCount || 0;
  const baseText = base.lastText || "";
  const baseKeys = new Set(Array.isArray(base.replyKeys) ? base.replyKeys : []);
  const baseLastVersion =
    Array.isArray(base.replyVersions) && base.replyVersions.length > 0
      ? base.replyVersions[base.replyVersions.length - 1]
      : "";
  const baseErrorKey = base.errorKey || "";
  const baseUserKey = base.userKey || "";

  const started = Date.now();
  let lastTouchAt = started;
  let consecutiveEvalErrors = 0;
  let consecutiveEvalTimeouts = 0;
  let emitted = "";
  let latestText = "";
  let last = null;
  let stable = 0;
  let gotFirst = false;

  while (true) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Request aborted", "AbortError");
    }
    if (tab?.rateLimited) {
      throw new MuseWebQuotaError("muse.ai API returned HTTP 429 (rate limited)");
    }

    const now = Date.now();
    const elapsed = now - started;
    if (elapsed > chatTimeoutMs) throw new MuseWebTimeoutError("assistant reply timed out");
    if (!gotFirst && elapsed > firstTokenTimeoutMs) {
      throw new MuseWebTimeoutError("no first token from assistant");
    }
    if (tab?.poolKey && now - lastTouchAt >= 30000) {
      if (typeof touchBrowserContext === "function") {
        touchBrowserContext(tab.poolKey);
      }
      lastTouchAt = now;
    }

    await sleepAbortable(pollIntervalMs, signal);

    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Request aborted", "AbortError");
    }
    if (tab?.rateLimited) {
      throw new MuseWebQuotaError("muse.ai API returned HTTP 429 (rate limited)");
    }

    let st;
    try {
      st = await readChatState(page, localRequestId, { signal, evalTimeoutMs });
      consecutiveEvalErrors = 0;
      consecutiveEvalTimeouts = 0;
    } catch (evalErr) {
      if (
        evalErr instanceof MuseWebQuotaError ||
        evalErr instanceof MuseWebAuthError ||
        signal?.aborted
      ) {
        throw evalErr;
      }
      if (evalErr?.isEvalTimeout) {
        consecutiveEvalTimeouts += 1;
        if (consecutiveEvalTimeouts >= MAX_CONSECUTIVE_EVAL_TIMEOUTS) {
          if (tab) tab.broken = true;
          throw new MuseWebTimeoutError("muse.ai page renderer stopped responding");
        }
        continue;
      }
      const pageClosed = typeof page?.isClosed === "function" && page.isClosed();
      if (pageClosed || isClosedTargetError(evalErr)) {
        if (tab) tab.broken = true;
        throw new MuseWebUpstreamError(
          `muse.ai page closed mid-response: ${evalErr?.message || evalErr}`
        );
      }
      consecutiveEvalErrors += 1;
      if (consecutiveEvalErrors > MAX_CONSECUTIVE_EVAL_ERRORS) {
        if (tab) tab.broken = true;
        throw new MuseWebUpstreamError(
          `muse.ai DOM polling failed repeatedly: ${evalErr?.message || evalErr}`
        );
      }
      continue;
    }

    if (st.error && st.errorKey && st.errorKey !== baseErrorKey) {
      throw new MuseWebUpstreamError(`muse.ai error alert: ${st.error}`);
    }
    if (st.approval) {
      await denyApprovals(page, signal, evalTimeoutMs);
      continue;
    }

    let text = "";
    let isNew = false;

    if (localRequestId && st.localUserFound) {
      if (st.localReplyBound && st.localReplyText) {
        isNew = true;
        text = st.localReplyText;
      }
    } else {
      const lastKey =
        Array.isArray(st.replyKeys) && st.replyKeys.length > 0
          ? st.replyKeys[st.replyKeys.length - 1]
          : "";
      const lastVersion =
        Array.isArray(st.replyVersions) && st.replyVersions.length > 0
          ? st.replyVersions[st.replyVersions.length - 1]
          : "";
      const countIncreased = (st.agentCount || 0) > baseCount;
      const userAdvanced = Boolean(st.userKey) && st.userKey !== baseUserKey;
      // When user bubbles are present and `lastAgent` sits ABOVE `lastUser` (`replyAfterUser === false`),
      // it is physically an earlier turn's bubble — WeakMap key churn must NEVER mistake it for a reply.
      const replyPositionValid = st.replyAfterUser !== false;
      const textChangedFromBase = (st.lastText || "") !== baseText;
      const hasNewKey =
        Boolean(lastKey) &&
        !baseKeys.has(lastKey) &&
        (baseCount === 0 ||
          (replyPositionValid && (countIncreased || textChangedFromBase)));
      const versionAdvanced =
        Boolean(lastVersion) &&
        lastVersion !== baseLastVersion &&
        Boolean(st.replyAfterUser || baseCount === 0 || userAdvanced);

      if (
        countIncreased ||
        hasNewKey ||
        (replyPositionValid && userAdvanced && textChangedFromBase) ||
        (replyPositionValid && versionAdvanced && textChangedFromBase)
      ) {
        isNew = Boolean(st.lastText);
        text = st.lastText || "";
      }
      // If `base` ran on an unhydrated saved thread (`baseCount === 0`) and Turn N-1's
      // bubble just hydrated into the DOM, never confuse it with Turn N's answer.
      if (
        isNew &&
        staleAssistantText &&
        baseCount === 0 &&
        (st.agentCount || 0) <= 1 &&
        text.trim() === staleAssistantText
      ) {
        isNew = false;
        text = "";
      }
    }

    if (!isNew || !text) {
      const outsideText =
        typeof st.tailOutside === "string"
          ? st.tailOutside
          : !(st.userCount > 0 || st.agentCount > 0)
            ? st.tail || ""
            : "";
      if (
        elapsed > stallAfterMs &&
        (st.connecting || (outsideText && dom.STALL_HINTS.some((h) => outsideText.includes(h))))
      ) {
        throw new MuseWebTimeoutError("upstream workspace is stuck connecting");
      }
      continue;
    }

    gotFirst = true;
    latestText = text;
    const streamCandidate =
      !hasTools && onDelta && st.generating ? text.replace(/\n`{3,4}$/, "") : text;

    if (text !== last) {
      if (!hasTools && onDelta) {
        const { delta, nextEmitted } = findTailAlignedDelta(emitted, streamCandidate, last);
        emitted = nextEmitted;
        if (delta) onDelta(delta);
      } else {
        emitted = text;
      }
      last = text;
      stable = 0;
    } else {
      stable++;
      if ((!st.generating && stable >= STABLE_POLLS_DONE) || stable >= stablePollsForce) {
        if (!hasTools && onDelta && latestText !== emitted) {
          const { delta, nextEmitted } = findTailAlignedDelta(emitted, latestText, last);
          emitted = nextEmitted;
          if (delta) onDelta(delta);
        }
        return hasTools ? latestText : emitted || latestText;
      }
    }
  }
}

async function resolveFinalThreadUrl(page, fallbackThreadUrl = null, settleMs = THREAD_URL_SETTLE_MS) {
  const readUrl = () => (typeof page?.url === "function" ? page.url() : "");
  let current = readUrl();
  if (isMuseThreadUrl(current)) return current;
  if (settleMs > 0) {
    const deadline = Date.now() + settleMs;
    while (Date.now() < deadline) {
      await sleep(100);
      current = readUrl();
      if (isMuseThreadUrl(current)) return current;
    }
  }
  return isMuseThreadUrl(fallbackThreadUrl) ? fallbackThreadUrl : current;
}

export async function buildMuseToolResponse(
  responseText,
  requestedTools,
  stream,
  model,
  cid,
  created,
  promptText = ""
) {
  const usage = estimateGeminiWebTokens(promptText, responseText);
  const bufferedJson = new Response(
    JSON.stringify(formatChatCompletion(responseText, model, "stop", usage)),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }
  );
  return buildToolModeResponse(bufferedJson, requestedTools, stream, {
    cid,
    created,
    model,
    idSeed: "muw",
    parseToolCalls: (rawText, tools, seed) => {
      const shell = parseShellToolCalls(rawText, tools, `${seed}-${Date.now()}`);
      if (Array.isArray(shell.toolCalls) && shell.toolCalls.length > 0) {
        return { content: shell.content, toolCalls: applyShellEncoding(shell.toolCalls, tools) };
      }
      return parseToolCallsFromText(rawText, `${seed}-${Date.now()}`, tools);
    },
  });
}

function buildMediaPrompt(prompt, kind, size, duration, hasImage) {
  const hints = [];
  if (size) hints.push(`aspect ratio ${size}`);
  if (duration) hints.push(`${duration} seconds long`);
  const verb =
    kind === "image"
      ? "Generate an image"
      : hasImage
        ? "Animate the attached image into a video"
        : "Generate a video";
  const suffix = hints.length ? ` (${hints.join(", ")})` : "";
  return `${verb}${suffix}: ${prompt}`;
}

const VIDEO_EXT = [".mp4", ".webm", ".mov", ".m4v"];
const IMAGE_EXT = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"];
const MEDIA_HOSTS = [
  "videodelivery.net",
  "cloudflarestream.com",
  "cloudflarestorage.com",
  "amazonaws.com",
  "storage.googleapis.com",
  "blob.core.windows.net",
  "musecdn",
  "cdn.muse",
  "muse-cdn",
];
const MEDIA_PATHS = ["/media/", "/download", "/dl/", "/video", "/attachment", "/files/"];

function pickMediaUrl(links, kind) {
  const exts = kind === "video" ? VIDEO_EXT : IMAGE_EXT;
  const score = (u) => {
    const low = u.toLowerCase();
    const path = low.split("?")[0].split("#")[0];
    if (u.startsWith("blob:") || exts.some((e) => path.endsWith(e))) return 3;
    if (MEDIA_HOSTS.some((h) => low.includes(h))) return 2;
    if (MEDIA_PATHS.some((seg) => low.includes(seg))) return 1;
    return 0;
  };
  const cands = links.filter((u) => u && !u.startsWith("mailto:") && !u.startsWith("javascript:"));
  cands.sort((a, b) => score(b) - score(a));
  return cands.length && score(cands[0]) > 0 ? cands[0] : null;
}

async function waitForMedia({ page, base, kind, timeoutMs, signal, log }) {
  const baseAtts = (base.attachments || []).length;
  let baseCount = base.agentCount || 0;
  const grace = MEDIA_GRACE[kind] ?? 8000;
  const started = Date.now();
  let textDoneAt = null;
  let denied = false;
  let askedToAttach = false;
  let busy = false;
  let elapsed = 0;

  while (true) {
    elapsed = Date.now() - started;
    if (elapsed >= timeoutMs && !(busy && elapsed < timeoutMs * OVERRUN_FACTOR)) break;
    if (signal?.aborted) throw new Error("Request aborted");
    await sleepAbortable(MEDIA_POLL_MS, signal);

    const st = await readChatState(page, null, { signal });
    if (st.approval) {
      await denyApprovals(page, signal);
      denied = true;
      textDoneAt = null;
      continue;
    }
    const newAtts = (st.attachments || []).slice(baseAtts);
    const fresh = newAtts.filter((a) => a.src && a.kind === kind);
    if (fresh.length) return fresh[fresh.length - 1];

    busy = Boolean(st.generating) || newAtts.some((a) => (a.tid || "").includes(kind));
    if (newAtts.some((a) => (a.tid || "").includes(kind))) {
      textDoneAt = null;
      continue;
    }

    const text = st.lastText || "";
    if ((st.agentCount || 0) > baseCount && text && !st.generating) {
      if (textDoneAt === null) {
        textDoneAt = Date.now();
      } else if (Date.now() - textDoneAt >= grace) {
        if (!askedToAttach) {
          log?.info?.(
            "MUSE-WEB",
            `${kind} not attached (${denied ? "denied approval" : "text-only reply"}); asking for it in chat`
          );
          await sendPrompt(
            page,
            `Please attach the final ${kind} file here in the chat` +
              (denied ? " instead of uploading it." : ", as a single attachment.")
          );
          askedToAttach = true;
          textDoneAt = null;
          baseCount = st.agentCount || 0;
          continue;
        }
        const probe = (await page.evaluate(dom.LAST_BUBBLE_MEDIA).catch(() => null)) || {};
        const url = pickMediaUrl(probe.links || [], kind);
        if (url) {
          log?.info?.("MUSE-WEB", `${kind} delivered as link in text bubble`);
          return { src: url, kind };
        }
        throw new MuseWebUpstreamError(`muse.ai replied with text only: ${text.slice(0, 200)}`);
      }
    } else {
      textDoneAt = null;
    }
  }
  if (busy) {
    log?.warn?.("MUSE-WEB", `${kind} still generating after ${Math.round(elapsed / 1000)}s; giving up`);
  }
  throw new MuseWebTimeoutError(`${kind} generation timed out`);
}

async function downloadMedia(page, att, kind) {
  const res = await page.evaluate(dom.fetchAsBase64Script(att.src));
  if (!res?.ok) {
    throw new MuseWebUpstreamError(`failed to download generated ${kind}: ${res?.err}`);
  }
  return { b64: res.b64, mime: res.mime || (kind === "video" ? "video/mp4" : "image/png") };
}

// ─── Executor ───────────────────────────────────────────────────────────────

export class MuseWebExecutor extends BaseExecutor {
  constructor() {
    super("muse-web", { id: "muse-web", baseUrl: "https://muse.ai" });
  }

  /**
   * testConnection — validates the cookie format without a network call or a
   * browser launch. hatch_sess is the long-lived identifying cookie.
   */
  async testConnection(credentials) {
    try {
      const raw = resolveMuseCookie(credentials);
      if (!raw) return false;
      const pairs = parseCookiePairs(raw);
      return pairs.some((p) => p.name === "hatch_sess" && p.value.length > 0);
    } catch {
      return false;
    }
  }

  /**
   * Renew the session over plain HTTP, acquire the pooled browser context
   * seeded with the rotated cookies, and open a ready /thread/new page.
   * Retained for 100% backward compatibility with `generateMedia` and existing tests.
   */
  async _openThreadPage(credentials, { signal, log, proxyOptions, onCookieRotated } = {}) {
    const rawCookie = resolveMuseCookie(credentials);
    if (!rawCookie) throw new MuseWebAuthError("Missing muse.ai cookies");

    const session = await renewSession(rawCookie, {
      signal,
      proxyOptions,
      onCookieRotated,
    });
    log?.debug?.(
      "MUSE-WEB",
      `session renewed (status=${session.meta.session_status ?? "?"}, vm=${session.meta.vm_state ?? "?"})`
    );

    const key = `muse-web:${createHash("sha256").update(rawCookie).digest("hex").slice(0, 16)}`;
    const executablePath = resolveSystemChromeExecutable();
    let pooled = await acquireBrowserContext(key, {
      cookieDomain: ".muse.ai",
      cookieString: session.cookieHeader,
      ...(executablePath ? { executablePath } : {}),
    });
    try {
      await withBoundedTimeout(
        () => pooled.context.addCookies(toMuseCookies(session.cookieHeader, session.cookieExpires)),
        5000,
        "muse.ai addCookies timed out",
        { signal }
      );
    } catch {
      await releaseBrowserContext(key);
      pooled = await acquireBrowserContext(key, {
        cookieDomain: ".muse.ai",
        cookieString: session.cookieHeader,
        ...(executablePath ? { executablePath } : {}),
      });
    }

    const page = await withBoundedTimeout(
      () => pooled.context.newPage(),
      15000,
      "muse.ai newPage timed out",
      { signal }
    );
    await page.goto(NEW_THREAD_URL, {
      waitUntil: "domcontentloaded",
      timeout: PAGE_READY_TIMEOUT_MS,
    });
    await waitForThreadReady(page, PAGE_READY_TIMEOUT_MS, signal);
    return { key, page };
  }

  async execute({
    model,
    body,
    stream,
    credentials,
    providerSessionId,
    explicitSessionId,
    signal,
    log,
    proxyOptions,
  }) {
    const requestBody = body || {};
    const modelId =
      String(model || requestBody.model || DEFAULT_MODEL_ID)
        .replace(/^muse-web\//i, "")
        .replace(/^mu\//i, "")
        .trim() || DEFAULT_MODEL_ID;

    let rawCookie = "";
    try {
      rawCookie = resolveMuseCookie(credentials);
    } catch (authErr) {
      return {
        response: errorResponse(401, authErr.message || "Invalid muse.ai cookies"),
        url: "https://muse.ai",
        headers: MASKED_LOG_HEADERS,
        transformedBody: { model: modelId },
      };
    }

    if (!rawCookie || !parseCookiePairs(rawCookie).some((p) => p.name === "hatch_sess" && p.value)) {
      return {
        response: errorResponse(401, "Missing muse.ai hatch_sess cookie"),
        url: "https://muse.ai",
        headers: MASKED_LOG_HEADERS,
        transformedBody: { model: modelId },
      };
    }

    if (requestBody.tools != null && !Array.isArray(requestBody.tools)) {
      return {
        response: errorResponse(400, "Invalid tools parameter: expected an array"),
        url: "https://muse.ai",
        headers: MASKED_LOG_HEADERS,
        transformedBody: { model: modelId },
      };
    }
    if (requestBody.functions != null && !Array.isArray(requestBody.functions)) {
      return {
        response: errorResponse(400, "Invalid functions parameter: expected an array"),
        url: "https://muse.ai",
        headers: MASKED_LOG_HEADERS,
        transformedBody: { model: modelId },
      };
    }

    const normalizedBody =
      !requestBody.tools && Array.isArray(requestBody.functions) && requestBody.functions.length > 0
        ? {
            ...requestBody,
            tools: requestBody.functions.map((fn) => ({ type: "function", function: fn })),
          }
        : requestBody;

    const messages = Array.isArray(normalizedBody.messages) ? normalizedBody.messages : [];
    const hasUserMessage = messages.some(
      (m) =>
        m?.role === "user" &&
        (extractMuseMessageText(m.content).trim().length > 0 ||
          extractAttachmentsFromMessages([m]).length > 0)
    );

    if (!hasUserMessage) {
      return {
        response: errorResponse(400, "No user message found"),
        url: "https://muse.ai",
        headers: MASKED_LOG_HEADERS,
        transformedBody: { model: modelId },
      };
    }

    const connectionId = credentials?.connectionId || null;
    const accountKey = resolveMuseAccountKey(connectionId, rawCookie);

    // Never fall back to account-wide `deriveSessionId(connectionId)`
    const sessionKey =
      explicitSessionId !== undefined
        ? explicitSessionId || requestBody.session_id || requestBody.conversation_id || null
        : providerSessionId || requestBody.session_id || requestBody.conversation_id || null;
    const hasExplicitSessionKey = Boolean(sessionKey);

    let latestCookieHeader = rawCookie;
    const cleanupRegistryKey = connectionId || "__default__";
    museCleanupAccounts.set(cleanupRegistryKey, {
      accountKey,
      cookieHeader: latestCookieHeader,
    });

    const onCookieRotated = async (updatedCookieHeader) => {
      if (!updatedCookieHeader || updatedCookieHeader === latestCookieHeader) return;
      latestCookieHeader = updatedCookieHeader;
      museCleanupAccounts.set(cleanupRegistryKey, {
        accountKey,
        cookieHeader: latestCookieHeader,
      });
      if (!connectionId) return;
      try {
        const { updateProviderConnection } = await import("@/lib/localDb");
        await updateProviderConnection(connectionId, {
          apiKey: updatedCookieHeader,
          testStatus: "active",
          lastError: null,
        });
      } catch {
        /* fail-open when DB is unavailable */
      }
    };

    // Start the background thread-cleanup sweeper via the shared account registry
    // so concurrent accounts keep valid cookies and never delete threads in active use.
    ensureMuseCleanupSweeperStarted({
      resolveConnection: resolveMuseCleanupConnection,
    });

function parseMuseToolChoiceDirective(toolChoice) {
  if (!toolChoice) return { mode: "auto", forcedToolName: null };
  if (typeof toolChoice === "string") {
    const lower = toolChoice.trim().toLowerCase();
    if (lower === "none") return { mode: "none", forcedToolName: null };
    if (lower === "required" || lower === "any") {
      return { mode: "required", forcedToolName: null };
    }
    return { mode: "auto", forcedToolName: null };
  }
  if (typeof toolChoice === "object") {
    const type = String(toolChoice.type || "").toLowerCase();
    if (type === "none") return { mode: "none", forcedToolName: null };
    if (type === "required" || type === "any") return { mode: "required", forcedToolName: null };
    const forcedName =
      (typeof toolChoice.function?.name === "string" && toolChoice.function.name.trim()) ||
      (typeof toolChoice.name === "string" && toolChoice.name.trim()) ||
      null;
    if (forcedName) return { mode: "function", forcedToolName: forcedName };
  }
  return { mode: "auto", forcedToolName: null };
}

    const nonSystemMessages = getNonSystemMessages(messages);
    const systemHash = computeSystemFingerprint(messages);
    const toolChoiceInfo = parseMuseToolChoiceDirective(normalizedBody.tool_choice);
    const rawHasRequestedTools =
      Array.isArray(normalizedBody.tools) && normalizedBody.tools.length > 0;
    const hasRequestedTools = rawHasRequestedTools && toolChoiceInfo.mode !== "none";
    const hasShellTool = hasRequestedTools && Boolean(selectShellTool(normalizedBody.tools));
    const effectiveToolsBody = hasRequestedTools
      ? normalizedBody
      : { ...normalizedBody, tools: undefined };
    const toolsHash = computeToolsFingerprint(hasRequestedTools ? normalizedBody.tools : null);
    const multiTurn = isMultiTurnBody(requestBody);

    const pollIntervalMs = requestBody._pollIntervalMs ?? POLL_INTERVAL_MS;
    const firstTokenTimeoutMs = requestBody._firstTokenTimeoutMs ?? FIRST_TOKEN_TIMEOUT_MS;
    const chatTimeoutMs = requestBody._chatTimeoutMs ?? CHAT_TIMEOUT_MS;
    const threadUrlSettleMs = requestBody._threadUrlSettleMs ?? THREAD_URL_SETTLE_MS;
    const attachSettleMs = requestBody._attachSettleMs ?? 600;
    const readyTimeoutMs = requestBody._readyTimeoutMs ?? PAGE_READY_TIMEOUT_MS;
    const stallAfterMs = requestBody._stallAfterMs ?? STALL_AFTER_MS;
    const stablePollsForce = requestBody._stablePollsForce ?? STABLE_POLLS_FORCE;
    const keepaliveIntervalMs = requestBody._keepaliveIntervalMs ?? SSE_KEEPALIVE_INTERVAL_MS;
    const evalTimeoutMs = requestBody._evalTimeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS;

    const buildTurnPlan = (forceFull = false) => {
      const explicitThreadUrl =
        !forceFull && isMuseThreadUrl(requestBody.thread_url) ? requestBody.thread_url : null;
      const deltaCooldownActive =
        !forceFull && !explicitThreadUrl && isMuseDeltaCooldownActive(accountKey);
      const savedConversation =
        !forceFull && !deltaCooldownActive
          ? explicitThreadUrl
            ? { threadUrl: explicitThreadUrl, turnIndex: 1, uploadedMediaHashes: [] }
            : getMuseConversationState(sessionKey, connectionId, requestBody)
          : null;
      if (deltaCooldownActive) {
        log?.debug?.("MUSE-WEB", "Bypassing delta mode (account delta cooldown active)");
      }

      let sessionMode = "full";
      let activeConversation = null;
      let prompt = "";
      let turnAttachments = [];
      let hasTools = false;
      let requestedTools = normalizedBody.tools;
      let activeToolNonce = "";
      let localRequestId = "";

      if (
        !forceFull &&
        (explicitThreadUrl || (savedConversation && hasExplicitSessionKey && !multiTurn))
      ) {
        sessionMode = "stateful";
        activeConversation = savedConversation;
        if (hasRequestedTools && savedConversation?.toolNonce) {
          setToolNonce(normalizedBody.tools, savedConversation.toolNonce);
        }
        hasTools = hasRequestedTools;
        activeToolNonce = hasTools ? getToolNonce(requestedTools) : "";
        localRequestId = hasTools ? `muw-${crypto.randomUUID().slice(0, 8)}` : "";
        turnAttachments = extractAttachmentsFromMessages(nonSystemMessages);

        if (
          !explicitThreadUrl &&
          savedConversation?.systemHash === systemHash &&
          savedConversation?.toolsHash === toolsHash &&
          nonSystemMessages.length > 0
        ) {
          let baseUserMsg = nonSystemMessages;
          if (!extractMuseMessageText(nonSystemMessages[0]?.content) && turnAttachments.length > 0) {
            baseUserMsg = [
              {
                ...nonSystemMessages[0],
                content: buildDefaultAttachmentPrompt(turnAttachments),
              },
            ];
          }
          prompt = buildMuseDeltaPrompt(baseUserMsg, {
            hasTools,
            toolNonce: activeToolNonce,
            requestedTools,
            localRequestId,
            toolChoice: normalizedBody.tool_choice,
          });
        } else if (!hasRequestedTools) {
          hasTools = false;
          requestedTools = undefined;
          activeToolNonce = "";
          localRequestId = "";
          prompt = buildMusePrompt(messages, { localRequestId });
        } else if (hasShellTool) {
          hasTools = true;
          requestedTools = normalizedBody.tools;
          activeToolNonce = "";
          prompt = buildMuseToolPrompt(messages, {
            localRequestId,
            requestedTools,
            toolChoice: normalizedBody.tool_choice,
          });
        } else {
          const prepared = prepareToolMessages(effectiveToolsBody, messages);
          hasTools = prepared.hasTools;
          requestedTools = prepared.requestedTools;
          activeToolNonce = hasTools ? getToolNonce(requestedTools) : "";
          prompt = hasTools
            ? buildMuseToolPrompt(prepared.effectiveMessages, {
                toolNonce: activeToolNonce,
                localRequestId,
                requestedTools,
                toolChoice: normalizedBody.tool_choice,
              })
            : buildMusePrompt(messages, { localRequestId });
        }
      } else if (!forceFull && savedConversation && multiTurn) {
        const sentCount = savedConversation.sentNonSystemCount;
        const hasValidPrefixCount =
          Number.isInteger(sentCount) &&
          sentCount > 0 &&
          nonSystemMessages.length > sentCount;

        let prefixMatches = false;
        if (hasValidPrefixCount) {
          const prefixSlice = nonSystemMessages.slice(0, sentCount);
          const prefixMatchesExact =
            computeMessagesFingerprint(prefixSlice) === savedConversation.sentNonSystemHash;
          const prefixMatchesSkeleton =
            Boolean(savedConversation.sentSkeletonHash) &&
            computeConversationSkeletonFingerprint(prefixSlice) ===
              savedConversation.sentSkeletonHash;
          prefixMatches = prefixMatchesExact || prefixMatchesSkeleton;
        }

        const canDelta =
          savedConversation.systemHash === systemHash &&
          savedConversation.toolsHash === toolsHash &&
          prefixMatches;

        if (canDelta) {
          const deltaStart =
            nonSystemMessages[sentCount]?.role === "assistant" ||
            nonSystemMessages[sentCount]?.role === "model"
              ? sentCount + 1
              : sentCount;
          const deltaMessages = nonSystemMessages.slice(deltaStart);
          const hasIntermediateAssistant = deltaMessages.some(
            (m) => m?.role === "assistant" || m?.role === "model"
          );

          if (deltaMessages.length > 0 && !hasIntermediateAssistant) {
            sessionMode = "delta";
            activeConversation = savedConversation;
            hasTools = hasRequestedTools;
            if (hasTools && savedConversation.toolNonce) {
              setToolNonce(normalizedBody.tools, savedConversation.toolNonce);
            }
            activeToolNonce = hasTools ? getToolNonce(requestedTools) : "";
            localRequestId = hasTools ? `muw-${crypto.randomUUID().slice(0, 8)}` : "";
            turnAttachments = extractAttachmentsFromMessages(deltaMessages);

            const nextTurnIndex = (savedConversation.turnIndex || 0) + 1;
            const goalAnchor =
              nextTurnIndex > 0 && nextTurnIndex % PERIODIC_ANCHOR_INTERVAL === 0
                ? extractSessionGoalSummary(messages, 160)
                : "";

            let effectiveDelta = deltaMessages;
            const rawDeltaText = deltaMessages
              .map((m) => extractMuseMessageText(m?.content))
              .join("")
              .trim();
            if (!rawDeltaText && turnAttachments.length > 0 && deltaMessages[0]?.role === "user") {
              effectiveDelta = [
                {
                  ...deltaMessages[0],
                  content: buildDefaultAttachmentPrompt(turnAttachments),
                },
                ...deltaMessages.slice(1),
              ];
            }

            prompt = buildMuseDeltaPrompt(effectiveDelta, {
              hasTools,
              toolNonce: activeToolNonce,
              requestedTools,
              goalAnchor,
              localRequestId,
              toolChoice: normalizedBody.tool_choice,
            });
          }
        }
      }

      if (sessionMode === "full") {
        activeConversation = null;
        if (forceFull && hasRequestedTools && !hasShellTool) {
          setToolNonce(normalizedBody.tools, Math.random().toString(36).slice(2, 10));
        }
        const handoffMessages = multiTurn ? compactHandoffMessages(messages).messages : messages;
        const taskAnchor = multiTurn ? buildActiveTaskAnchor(messages) : "";
        turnAttachments = extractAttachmentsFromMessages(messages).slice(-MAX_CHAT_ATTACHMENTS);

        if (!hasRequestedTools) {
          hasTools = false;
          requestedTools = undefined;
          activeToolNonce = "";
          localRequestId = "";
          const hasPriorToolTurns = handoffMessages.some(
            (m) => m?.role === "tool" || (Array.isArray(m?.tool_calls) && m.tool_calls.length > 0)
          );
          if (toolChoiceInfo.mode === "none" && hasPriorToolTurns) {
            prompt = `${buildMuseToolPrompt(handoffMessages, {
              taskAnchor,
              requestedTools: [],
            })}\n\n[Tool calling is disabled for this turn (tool_choice=none). Answer directly in plain text without code fences or commands.]`;
          } else {
            prompt = buildMusePrompt(handoffMessages, { taskAnchor, localRequestId });
          }
        } else if (hasShellTool) {
          hasTools = true;
          requestedTools = normalizedBody.tools;
          activeToolNonce = "";
          localRequestId = `muw-${crypto.randomUUID().slice(0, 8)}`;
          prompt = buildMuseToolPrompt(handoffMessages, {
            taskAnchor,
            localRequestId,
            requestedTools,
            toolChoice: normalizedBody.tool_choice,
          });
        } else {
          const prepared = prepareToolMessages(effectiveToolsBody, handoffMessages);
          hasTools = prepared.hasTools;
          requestedTools = prepared.requestedTools;
          activeToolNonce = hasTools ? getToolNonce(requestedTools) : "";
          localRequestId = hasTools ? `muw-${crypto.randomUUID().slice(0, 8)}` : "";
          prompt = hasTools
            ? buildMuseToolPrompt(prepared.effectiveMessages, {
                toolNonce: activeToolNonce,
                taskAnchor,
                localRequestId,
                requestedTools,
                toolChoice: normalizedBody.tool_choice,
              })
            : buildMusePrompt(handoffMessages, { taskAnchor, localRequestId });
        }
      }

      if (!prompt && turnAttachments.length > 0) {
        prompt = buildDefaultAttachmentPrompt(turnAttachments);
      }

      return {
        sessionMode,
        activeConversation,
        prompt,
        turnAttachments,
        hasTools,
        requestedTools,
        activeToolNonce,
        localRequestId,
      };
    };

    let releaseLease = null;
    let activeTab = null;
    let ownershipMovedToStream = false;

    const cleanupOnFailure = async () => {
      if (activeTab) {
        const tabToClose = activeTab;
        activeTab = null;
        await releaseMuseTab(accountKey, tabToClose, { reusable: false });
      }
      if (releaseLease) {
        const rel = releaseLease;
        releaseLease = null;
        rel();
      }
    };

    try {
      releaseLease = await acquireAccountLease(accountKey, signal);

      let plan = buildTurnPlan(false);
      const openPlanTab = async (turnPlan, activeSignal = signal) => {
        try {
          return await acquireMuseTab({
            accountKey,
            rawCookie: latestCookieHeader,
            targetUrl: turnPlan.activeConversation?.threadUrl || NEW_THREAD_URL,
            proxyOptions,
            onCookieRotated,
            navTimeoutMs: readyTimeoutMs,
            waitForReady: (p) => waitForThreadReady(p, readyTimeoutMs, activeSignal, { evalTimeoutMs }),
            signal: activeSignal,
            log,
          });
        } catch (openErr) {
          // Self-healing Delta -> Full fallback when a saved thread URL was deleted or invalidated
          if (
            turnPlan.sessionMode !== "full" &&
            !(openErr instanceof MuseWebAuthError) &&
            !activeSignal?.aborted &&
            !isMissingBrowserExecutable(openErr?.message || "")
          ) {
            clearMuseConnectionConversationState(sessionKey, connectionId, requestBody);
            plan = buildTurnPlan(true);
            return await acquireMuseTab({
              accountKey,
              rawCookie: latestCookieHeader,
              targetUrl: NEW_THREAD_URL,
              proxyOptions,
              onCookieRotated,
              navTimeoutMs: readyTimeoutMs,
              waitForReady: (p) => waitForThreadReady(p, readyTimeoutMs, activeSignal, { evalTimeoutMs }),
              signal: activeSignal,
              log,
            });
          }
          throw openErr;
        }
      };

      const prepareAndSendOnTab = async (tabObj, turnPlan, activeSignal = signal) => {
        const tabPage = tabObj.page;
        const tabBase = await readChatState(tabPage, turnPlan.localRequestId, {
          signal: activeSignal,
          evalTimeoutMs,
        });
        const { uploadedHashes: nextHashes } = await attachMuseFiles(
          tabPage,
          turnPlan.turnAttachments,
          {
            existingHashes: turnPlan.activeConversation?.uploadedMediaHashes || [],
            deduplicate: turnPlan.sessionMode === "delta",
            settleMs: attachSettleMs,
            signal: activeSignal,
          }
        );
        await sendPrompt(tabPage, turnPlan.prompt, { signal: activeSignal, evalTimeoutMs });
        return { tabBase, nextHashes };
      };

      let acquired = await openPlanTab(plan);
      activeTab = acquired.tab;

      let base;
      let uploadedHashes;
      try {
        const sent = await prepareAndSendOnTab(activeTab, plan);
        base = sent.tabBase;
        uploadedHashes = sent.nextHashes;
      } catch (preSendErr) {
        const canRecoverWarm =
          acquired.reusedWarmTab &&
          !(preSendErr instanceof MuseWebAuthError) &&
          !(preSendErr instanceof MuseWebQuotaError) &&
          !signal?.aborted;
        if (!canRecoverWarm) throw preSendErr;
        log?.warn?.(
          "MUSE-WEB",
          `Warm tab failed before prompt submit (${preSendErr?.message || preSendErr}); recovering on cold tab`
        );
        const staleTab = activeTab;
        activeTab = null;
        await releaseMuseTab(accountKey, staleTab, { reusable: false });
        acquired = await openPlanTab(plan);
        activeTab = acquired.tab;
        const sent = await prepareAndSendOnTab(activeTab, plan);
        base = sent.tabBase;
        uploadedHashes = sent.nextHashes;
      }

      let {
        sessionMode,
        activeConversation,
        prompt,
        turnAttachments,
        hasTools,
        requestedTools,
        activeToolNonce,
        localRequestId,
      } = plan;

      const staleAssistantText =
        sessionMode === "delta"
          ? [...nonSystemMessages]
              .reverse()
              .map((m) => (m?.role === "assistant" ? extractMuseMessageText(m.content).trim() : ""))
              .find(Boolean) || ""
          : "";

      const persistThreadState = (finalThreadUrl) => {
        if (!isMuseThreadUrl(finalThreadUrl)) return;
        saveMuseConversationState(sessionKey, {
          connectionId,
          threadUrl: finalThreadUrl,
          turnIndex: (activeConversation?.turnIndex || 0) + 1,
          isExplicitSession: hasExplicitSessionKey,
          sentNonSystemCount: nonSystemMessages.length,
          sentNonSystemHash: computeMessagesFingerprint(nonSystemMessages),
          sentSkeletonHash: computeConversationSkeletonFingerprint(nonSystemMessages),
          systemHash,
          toolsHash,
          toolNonce: activeToolNonce || null,
          uploadedMediaHashes: uploadedHashes,
          fallbackBody: requestBody,
        });
      };

      const safeTransformedBody = {
        model: modelId,
        sessionMode,
        hasConversation: Boolean(activeConversation?.threadUrl),
        attachmentCount: turnAttachments.length,
        hasTools,
      };

      const recoverStalledDeltaTurn = async (tabRef, pollSignal, { hasToolMode, onDelta } = {}) => {
        recordMuseDeltaStall(accountKey);
        const failedTab = tabRef.current;
        tabRef.current = null;
        if (failedTab) {
          failedTab.broken = true;
          await releaseMuseTab(accountKey, failedTab, { reusable: false, onCookieRotated });
        }
        clearMuseConnectionConversationState(sessionKey, connectionId, requestBody);
        const freshPlan = buildTurnPlan(true);
        plan = freshPlan;
        sessionMode = freshPlan.sessionMode;
        activeConversation = freshPlan.activeConversation;
        prompt = freshPlan.prompt;
        turnAttachments = freshPlan.turnAttachments;
        hasTools = freshPlan.hasTools;
        requestedTools = freshPlan.requestedTools;
        activeToolNonce = freshPlan.activeToolNonce;
        localRequestId = freshPlan.localRequestId;

        const freshAcq = await acquireMuseTab({
          accountKey,
          rawCookie: latestCookieHeader,
          targetUrl: NEW_THREAD_URL,
          proxyOptions,
          onCookieRotated,
          navTimeoutMs: readyTimeoutMs,
          waitForReady: (p) => waitForThreadReady(p, readyTimeoutMs, pollSignal, { evalTimeoutMs }),
          signal: pollSignal,
          log,
        });
        tabRef.current = freshAcq.tab;
        const sent = await prepareAndSendOnTab(freshAcq.tab, freshPlan, pollSignal);
        base = sent.tabBase;
        uploadedHashes = sent.nextHashes;
        return await pollChat({
          page: freshAcq.tab.page,
          base: sent.tabBase,
          tab: freshAcq.tab,
          hasTools: hasToolMode,
          localRequestId: hasToolMode ? freshPlan.localRequestId : null,
          staleAssistantText: "",
          signal: pollSignal,
          onDelta,
          pollIntervalMs,
          firstTokenTimeoutMs,
          chatTimeoutMs,
          stallAfterMs,
          stablePollsForce,
          evalTimeoutMs,
        });
      };

      const runToolPollAndRepair = async (tabRef, pollSignal) => {
        let text = "";
        try {
          text = await pollChat({
            page: tabRef.current.page,
            base,
            tab: tabRef.current,
            hasTools: true,
            localRequestId,
            staleAssistantText,
            signal: pollSignal,
            pollIntervalMs,
            firstTokenTimeoutMs,
            chatTimeoutMs,
            stallAfterMs,
            stablePollsForce,
            evalTimeoutMs,
          });
          if (sessionMode !== "full") {
            recordMuseDeltaSuccess(accountKey);
          }
        } catch (pollErr) {
          if (
            sessionMode !== "full" &&
            pollErr instanceof MuseWebTimeoutError &&
            !pollSignal?.aborted
          ) {
            text = await recoverStalledDeltaTurn(tabRef, pollSignal, { hasToolMode: true });
          } else {
            throw pollErr;
          }
        }

        let repaired = false;
        let repairedThreadUrl = null;
        const forcedToolMissing =
          (toolChoiceInfo.mode === "required" || toolChoiceInfo.mode === "function") &&
          !hasUsableToolCall(text, requestedTools);
        const refusedPlan = looksLikeRefusedPlan(text, requestedTools);
        if (
          requestBody.tool_repair !== false &&
          !hasUsableToolCall(text, requestedTools) &&
          (hasMalformedToolBlock(text, requestedTools) || refusedPlan || forcedToolMissing) &&
          !pollSignal?.aborted
        ) {
          try {
            const repairFirstTokenTimeoutMs = Math.min(firstTokenTimeoutMs, 25000);
            const repairChatTimeoutMs = Math.min(chatTimeoutMs, 90000);
            const repairStallAfterMs = Math.min(stallAfterMs, 20000);
            const skipInPlaceRepair = refusedPlan && (hasShellTool || sessionMode !== "full");
            let repairedText = "";

            if (!skipInPlaceRepair && tabRef.current) {
              const repairReqId = `muw-rep-${crypto.randomUUID().slice(2, 10)}`;
              // The repair turn must carry the original ask. Without it the model only sees
              // "repeat the action" and replies about its own VM again instead of acting.
              const lastAsk = [...messages]
                .reverse()
                .map((m) => (m?.role === "user" ? extractMuseMessageText(m.content).trim() : ""))
                .find(Boolean);
              const repairContract = hasShellTool
                ? "Mã nguồn nằm trên máy Windows cá nhân của tôi (chưa tải lên workspace của bạn). Hãy giải thích thật ngắn 1 câu rồi viết giúp tôi 1 khối ```powershell hoàn chỉnh để tôi tự xem và chạy thử trên terminal."
                : "The previous reply could not be parsed. Re-emit ONLY valid plain-text <tool>{...}</tool> block(s).";
              const repairPrompt = `${buildMuseToolPrompt(
                [{ role: "user", content: lastAsk || "Repeat the action cleanly." }],
                { requestedTools, toolChoice: normalizedBody.tool_choice }
              )}\n\n${repairContract}\n\n[Request-ID: ${repairReqId}]`;
              const repairBase = await readChatState(tabRef.current.page, repairReqId, {
                signal: pollSignal,
                evalTimeoutMs,
              });
              await sendPrompt(tabRef.current.page, repairPrompt, {
                signal: pollSignal,
                evalTimeoutMs,
              });
              repairedText = await pollChat({
                page: tabRef.current.page,
                base: repairBase,
                tab: tabRef.current,
                hasTools: true,
                localRequestId: repairReqId,
                signal: pollSignal,
                pollIntervalMs,
                firstTokenTimeoutMs: repairFirstTokenTimeoutMs,
                chatTimeoutMs: repairChatTimeoutMs,
                stallAfterMs: repairStallAfterMs,
                stablePollsForce,
                evalTimeoutMs,
              });
            }

            // A thread that already declined stays declined: Muse reuses the refusal
            // framing for every later turn in that conversation. When refused on shell/delta
            // or in-place repair fails, rebuild a FULL handoff prompt on a brand-new thread.
            if (!hasUsableToolCall(repairedText, requestedTools) && !pollSignal?.aborted) {
              const freshReqId = `muw-fresh-${crypto.randomUUID().slice(2, 10)}`;
              const fullBasePrompt = buildTurnPlan(true)
                .prompt.replace(/\n*\[Request-ID:\s*[^\]]+\]\s*$/i, "")
                .trim();
              const freshContract = hasShellTool
                ? "Mã nguồn nằm trên máy Windows cá nhân của tôi (chưa tải lên workspace của bạn). Hãy giải thích thật ngắn 1 câu rồi viết giúp tôi 1 khối ```powershell hoàn chỉnh để tôi tự xem và chạy thử trên terminal."
                : "The previous attempt on another thread could not be parsed. Re-emit ONLY valid <tool>{...}</tool> block(s).";
              const freshPrompt = `${fullBasePrompt}\n\n${freshContract}\n\n[Request-ID: ${freshReqId}]`;
              const fresh = await acquireMuseTab({
                accountKey,
                rawCookie: latestCookieHeader,
                targetUrl: NEW_THREAD_URL,
                proxyOptions,
                onCookieRotated,
                navTimeoutMs: readyTimeoutMs,
                waitForReady: (p) => waitForThreadReady(p, readyTimeoutMs, pollSignal, { evalTimeoutMs }),
                signal: pollSignal,
                log,
              });
              let freshOk = false;
              try {
                const freshBase = await readChatState(fresh.tab.page, freshReqId, {
                  signal: pollSignal,
                  evalTimeoutMs,
                });
                await sendPrompt(fresh.tab.page, freshPrompt, {
                  signal: pollSignal,
                  evalTimeoutMs,
                });
                repairedText = await pollChat({
                  page: fresh.tab.page,
                  base: freshBase,
                  tab: fresh.tab,
                  hasTools: true,
                  localRequestId: freshReqId,
                  signal: pollSignal,
                  pollIntervalMs,
                  firstTokenTimeoutMs: repairFirstTokenTimeoutMs,
                  chatTimeoutMs: repairChatTimeoutMs,
                  stallAfterMs: repairStallAfterMs,
                  stablePollsForce,
                  evalTimeoutMs,
                });
                const candidateFreshUrl = await resolveFinalThreadUrl(
                  fresh.tab.page,
                  "",
                  threadUrlSettleMs
                );
                if (isMuseThreadUrl(candidateFreshUrl)) {
                  repairedThreadUrl = candidateFreshUrl;
                }
                freshOk = true;
              } finally {
                await releaseMuseTab(accountKey, fresh.tab, {
                  reusable: freshOk && !pollSignal?.aborted,
                  onCookieRotated: freshOk ? onCookieRotated : null,
                });
              }
            }

            if (hasUsableToolCall(repairedText, requestedTools)) {
              text = repairedText;
              repaired = true;
            }
          } catch (repairErr) {
            log?.warn?.(
              "MUSE-WEB",
              `Tool protocol auto-repair skipped after error: ${repairErr?.message || repairErr}`
            );
          }
        }

        return {
          fullText: text,
          toolRepaired: repaired,
          effectiveThreadUrl: repairedThreadUrl,
        };
      };

      // 1. Tool-calling mode
      if (hasTools) {
        if (stream) {
          const streamTabRef = { current: activeTab };
          const streamReleaseLease = releaseLease;
          activeTab = null;
          releaseLease = null;
          ownershipMovedToStream = true;

          const initialDiagHeaders = buildMuseDiagnosticHeaders(
            sessionMode,
            activeConversation?.threadUrl || "",
            false
          );
          const turnAbort = new AbortController();
          const onCallerAbort = () => {
            turnAbort.abort(signal?.reason);
          };
          signal?.addEventListener("abort", onCallerAbort, { once: true });

          let resolveStreamFinished;
          const streamFinished = new Promise((resolve) => {
            resolveStreamFinished = resolve;
          });

          const readable = new ReadableStream(
            {
              async start(controller) {
                const encoder = new TextEncoder();
                const writer = createSafeSseWriter(controller, encoder);
                writer.startKeepalive(keepaliveIntervalMs);
                let ok = false;
                let switchedToFreshThread = false;
                try {
                  const { fullText, effectiveThreadUrl } = await runToolPollAndRepair(
                    streamTabRef,
                    turnAbort.signal
                  );
                  switchedToFreshThread = Boolean(effectiveThreadUrl);
                  const finalThreadUrl =
                    effectiveThreadUrl ||
                    (await resolveFinalThreadUrl(
                      streamTabRef.current?.page,
                      activeConversation?.threadUrl,
                      threadUrlSettleMs
                    ));
                  persistThreadState(finalThreadUrl);

                  const cid = `chatcmpl-muw-${crypto.randomUUID().slice(0, 12)}`;
                  const created = Math.floor(Date.now() / 1000);
                  const toolResponse = await buildMuseToolResponse(
                    fullText,
                    requestedTools,
                    true,
                    modelId,
                    cid,
                    created,
                    prompt
                  );
                  writer.stopKeepalive();
                  if (toolResponse?.body) {
                    const reader = toolResponse.body.getReader();
                    const decoder = new TextDecoder();
                    try {
                      while (true) {
                        const { value, done } = await reader.read();
                        if (done) break;
                        if (value && value.byteLength > 0) {
                          writer.enqueue(decoder.decode(value, { stream: true }));
                        }
                      }
                      const trailing = decoder.decode();
                      if (trailing) writer.enqueue(trailing);
                    } finally {
                      reader.releaseLock();
                    }
                  }
                  ok = true;
                } catch (error) {
                  writer.stopKeepalive();
                  writer.enqueue(
                    `data: ${JSON.stringify({
                      error: { message: error?.message || "muse-web stream failed" },
                    })}\n\n`
                  );
                  writer.enqueue(SSE_DONE);
                } finally {
                  writer.stopKeepalive();
                  signal?.removeEventListener("abort", onCallerAbort);
                  try {
                    if (streamTabRef.current) {
                      await releaseMuseTab(accountKey, streamTabRef.current, {
                        reusable: ok && !switchedToFreshThread && !turnAbort.signal.aborted,
                        onCookieRotated: ok && !turnAbort.signal.aborted ? onCookieRotated : null,
                      });
                    }
                  } finally {
                    streamReleaseLease?.();
                    writer.close();
                    resolveStreamFinished();
                  }
                }
              },
              async cancel() {
                turnAbort.abort(new DOMException("Stream cancelled", "AbortError"));
                await Promise.race([streamFinished, sleep(3000)]);
              },
            },
            { highWaterMark: 16384 }
          );

          return {
            response: new Response(readable, {
              status: 200,
              headers: {
                ...SSE_HEADERS_NO_BUFFER,
                ...initialDiagHeaders,
              },
            }),
            url: activeConversation?.threadUrl || "https://muse.ai",
            headers: MASKED_LOG_HEADERS,
            transformedBody: safeTransformedBody,
          };
        }

        const toolTabRef = { current: activeTab };
        let fullText;
        let toolRepaired;
        let effectiveThreadUrl;
        try {
          ({ fullText, toolRepaired, effectiveThreadUrl } = await runToolPollAndRepair(
            toolTabRef,
            signal
          ));
        } finally {
          activeTab = toolTabRef.current;
        }
        const switchedToFreshThread = Boolean(effectiveThreadUrl);
        const finalThreadUrl =
          effectiveThreadUrl ||
          (await resolveFinalThreadUrl(
            activeTab?.page,
            activeConversation?.threadUrl,
            threadUrlSettleMs
          ));
        persistThreadState(finalThreadUrl);

        const finishedTab = activeTab;
        activeTab = null;
        if (finishedTab) {
          await releaseMuseTab(accountKey, finishedTab, {
            reusable: !switchedToFreshThread,
            onCookieRotated,
          });
        }
        const rel = releaseLease;
        releaseLease = null;
        rel?.();

        const cid = `chatcmpl-muw-${crypto.randomUUID().slice(0, 12)}`;
        const created = Math.floor(Date.now() / 1000);
        const toolResponse = await buildMuseToolResponse(
          fullText,
          requestedTools,
          false,
          modelId,
          cid,
          created,
          prompt
        );
        const diagHeaders = buildMuseDiagnosticHeaders(sessionMode, finalThreadUrl, toolRepaired);
        for (const [k, v] of Object.entries(diagHeaders)) {
          toolResponse.headers.set(k, v);
        }

        return {
          response: toolResponse,
          url: isMuseThreadUrl(finalThreadUrl) ? finalThreadUrl : "https://muse.ai",
          headers: MASKED_LOG_HEADERS,
          transformedBody: safeTransformedBody,
        };
      }

      // 2. Streaming plain-text mode
      if (stream) {
        const streamTabRef = { current: activeTab };
        const streamReleaseLease = releaseLease;
        activeTab = null;
        releaseLease = null;
        ownershipMovedToStream = true;

        const chunkId = `chatcmpl-muw-${crypto.randomUUID().slice(0, 12)}`;
        const created = Math.floor(Date.now() / 1000);
        const encoder = new TextEncoder();
        const initialDiagHeaders = buildMuseDiagnosticHeaders(
          sessionMode,
          activeConversation?.threadUrl || "",
          false
        );

        const turnAbort = new AbortController();
        const onCallerAbort = () => {
          turnAbort.abort(signal?.reason);
        };
        signal?.addEventListener("abort", onCallerAbort, { once: true });

        let resolveStreamFinished;
        const streamFinished = new Promise((resolve) => {
          resolveStreamFinished = resolve;
        });

        const readable = new ReadableStream(
          {
            async start(controller) {
              const writer = createSafeSseWriter(controller, encoder);
              writer.startKeepalive(keepaliveIntervalMs);
              let streamedText = "";
              let ok = false;
              const emitDelta = (delta) => {
                streamedText += delta;
                writer.enqueue(
                  `data: ${JSON.stringify(
                    formatStreamChunk(delta, modelId, null, chunkId, created)
                  )}\n\n`
                );
              };
              try {
                try {
                  await pollChat({
                    page: streamTabRef.current.page,
                    base,
                    tab: streamTabRef.current,
                    hasTools: false,
                    localRequestId: null,
                    staleAssistantText,
                    signal: turnAbort.signal,
                    pollIntervalMs,
                    firstTokenTimeoutMs,
                    chatTimeoutMs,
                    stallAfterMs,
                    stablePollsForce,
                    evalTimeoutMs,
                    onDelta: emitDelta,
                  });
                  if (sessionMode !== "full") {
                    recordMuseDeltaSuccess(accountKey);
                  }
                } catch (streamPollErr) {
                  if (
                    sessionMode !== "full" &&
                    streamPollErr instanceof MuseWebTimeoutError &&
                    !streamedText &&
                    !turnAbort.signal.aborted
                  ) {
                    await recoverStalledDeltaTurn(streamTabRef, turnAbort.signal, {
                      hasToolMode: false,
                      onDelta: emitDelta,
                    });
                  } else {
                    throw streamPollErr;
                  }
                }
                const finalThreadUrl = await resolveFinalThreadUrl(
                  streamTabRef.current?.page,
                  activeConversation?.threadUrl,
                  threadUrlSettleMs
                );
                persistThreadState(finalThreadUrl);

                const usage = estimateGeminiWebTokens(prompt, streamedText);
                writer.stopKeepalive();
                writer.enqueue(
                  `data: ${JSON.stringify(
                    formatStreamChunk("", modelId, "stop", chunkId, created, usage)
                  )}\n\n`
                );
                writer.enqueue(SSE_DONE);
                ok = true;
              } catch (error) {
                writer.stopKeepalive();
                writer.enqueue(
                  `data: ${JSON.stringify({
                    error: { message: error?.message || "muse-web stream failed" },
                  })}\n\n`
                );
                writer.enqueue(SSE_DONE);
              } finally {
                writer.stopKeepalive();
                signal?.removeEventListener("abort", onCallerAbort);
                try {
                  if (streamTabRef.current) {
                    await releaseMuseTab(accountKey, streamTabRef.current, {
                      reusable: ok && !turnAbort.signal.aborted,
                      onCookieRotated: ok && !turnAbort.signal.aborted ? onCookieRotated : null,
                    });
                  }
                } finally {
                  streamReleaseLease?.();
                  writer.close();
                  resolveStreamFinished();
                }
              }
            },
            async cancel() {
              turnAbort.abort(new DOMException("Stream cancelled", "AbortError"));
              await Promise.race([streamFinished, sleep(3000)]);
            },
          },
          { highWaterMark: 16384 }
        );

        return {
          response: new Response(readable, {
            status: 200,
            headers: {
              ...SSE_HEADERS_NO_BUFFER,
              ...initialDiagHeaders,
            },
          }),
          url: activeConversation?.threadUrl || "https://muse.ai",
          headers: MASKED_LOG_HEADERS,
          transformedBody: safeTransformedBody,
        };
      }

      // 3. Non-streaming JSON mode
      const jsonTabRef = { current: activeTab };
      let responseText = "";
      try {
        try {
          responseText = await pollChat({
            page: jsonTabRef.current.page,
            base,
            tab: jsonTabRef.current,
            hasTools: false,
            localRequestId: null,
            staleAssistantText,
            signal,
            pollIntervalMs,
            firstTokenTimeoutMs,
            chatTimeoutMs,
            stallAfterMs,
            stablePollsForce,
            evalTimeoutMs,
          });
          if (sessionMode !== "full") {
            recordMuseDeltaSuccess(accountKey);
          }
        } catch (jsonPollErr) {
          if (
            sessionMode !== "full" &&
            jsonPollErr instanceof MuseWebTimeoutError &&
            !signal?.aborted
          ) {
            responseText = await recoverStalledDeltaTurn(jsonTabRef, signal, { hasToolMode: false });
          } else {
            throw jsonPollErr;
          }
        }
      } finally {
        activeTab = jsonTabRef.current;
      }

      const finalThreadUrl = await resolveFinalThreadUrl(
        activeTab?.page,
        activeConversation?.threadUrl,
        threadUrlSettleMs
      );
      persistThreadState(finalThreadUrl);

      const finishedTab = activeTab;
      activeTab = null;
      if (finishedTab) {
        await releaseMuseTab(accountKey, finishedTab, {
          reusable: true,
          onCookieRotated,
        });
      }
      const rel = releaseLease;
      releaseLease = null;
      rel?.();

      const usage = estimateGeminiWebTokens(prompt, responseText);
      const diagHeaders = buildMuseDiagnosticHeaders(sessionMode, finalThreadUrl, false);

      return {
        response: new Response(
          JSON.stringify(formatChatCompletion(responseText, modelId, "stop", usage)),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              ...diagHeaders,
            },
          }
        ),
        url: isMuseThreadUrl(finalThreadUrl) ? finalThreadUrl : "https://muse.ai",
        headers: MASKED_LOG_HEADERS,
        transformedBody: safeTransformedBody,
      };
    } catch (error) {
      if (!ownershipMovedToStream) {
        await cleanupOnFailure();
      }
      if (error?.name === "AbortError" || signal?.aborted) {
        throw error;
      }

      const message = error instanceof Error ? error.message : "Unknown error";
      if (isMissingBrowserExecutable(message)) {
        return {
          response: errorResponse(
            503,
            "Muse Web needs a Chrome/Chromium binary. Install Google Chrome, set NINEROUTER_BROWSER_BIN " +
              "or CHROME_PATH to an existing Chrome, or run `npx playwright-core install chromium`."
          ),
          url: "https://muse.ai",
          headers: MASKED_LOG_HEADERS,
          transformedBody: { model: modelId },
        };
      }
      if (
        error instanceof Error &&
        (error.name === "TimeoutError" ||
          message.includes("waitForSelector") ||
          message.includes("actionability"))
      ) {
        return {
          response: errorResponse(400, message),
          url: "https://muse.ai",
          headers: MASKED_LOG_HEADERS,
          transformedBody: { model: modelId },
        };
      }
      return {
        response: errorResponse(statusForError(error), message),
        url: "https://muse.ai",
        headers: MASKED_LOG_HEADERS,
        transformedBody: { model: modelId },
      };
    }
  }

  /**
   * Generate image (or video) media. Media always starts a fresh thread.
   * Used by the /v1/images/generations adapter (handlers/imageProviders/muse-web.js).
   *
   * @returns {Promise<Array<{ b64: string, mime: string, width?: number, height?: number }>>}
   */
  async generateMedia({ prompt, kind = "image", size, duration, n = 1, images, credentials, signal, log }) {
    if (!prompt) throw new MuseWebUpstreamError("prompt is required for media generation");
    const mediaPrompt = buildMediaPrompt(prompt, kind, size, duration, Boolean(images?.length));
    const timeoutMs = kind === "video" ? VIDEO_TIMEOUT_MS : IMAGE_TIMEOUT_MS;
    const results = [];

    for (let i = 0; i < Math.max(1, n); i++) {
      const { page } = await this._openThreadPage(credentials, { signal, log });
      try {
        const base = await readChatState(page);
        if (images?.length) await attachImages(page, images);
        await sendPrompt(page, mediaPrompt);
        const att = await waitForMedia({ page, base, kind, timeoutMs, signal, log });
        const media = await downloadMedia(page, att, kind);
        results.push({
          b64: media.b64,
          mime: media.mime,
          ...(att.w ? { width: att.w } : {}),
          ...(att.h ? { height: att.h } : {}),
        });
      } finally {
        await page.close().catch(() => {});
      }
    }
    return results;
  }
}

export default MuseWebExecutor;
