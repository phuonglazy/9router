// WebChannel `processSession` 4-step turn execution and `content-push.googleapis.com`
// resumable multimodal attachment upload for Gemini Web.
// Ported from gpt4free `g4f/Provider/needs_auth/Gemini.py`.

import crypto from "node:crypto";
import { lookup } from "node:dns/promises";
import { Agent } from "undici";
import { BLOCKED_HOSTS } from "../../config/mediaConfig.js";
import { serializeCookieMap } from "../../utils/geminiCookies.js";
import { fetchImageAsBase64 } from "../../translator/concerns/image.js";
import { applyResponseSetCookies } from "./accountState.js";
import { closeIsolatedResponse, geminiWebFetch } from "./httpClient.js";
import {
  buildModelExtensionBinHeaders,
  buildProcessSessionMessage,
  buildProcessSessionSetup,
  FRAME_ANSWERED_MODEL_ID_PATH,
  FRAME_ANSWERED_MODEL_NAME_PATH,
  FRAME_CID_PATH,
  FRAME_COMPLETE_PATH,
  FRAME_RCID_PATH,
  FRAME_RID_PATH,
  FRAME_TEXT_PATH,
  FRAME_THOUGHT_PATH,
  inferMimeTypeFromName,
  normalizeUploadEntry,
  pbIntAt,
  pbWalkText,
} from "./protobuf.js";
import {
  ChannelAuthError,
  checkChannelErrorPayload,
  cleanGeminiText,
  couldBeSoftError,
  createGeminiErrorFromCode,
  DEFAULT_UPLOAD_PUSH_ID,
  extractGeminiErrorCode,
  extractGeminiSafetyBlockNotice,
  getModelHeaders,
  isSoftError,
  makeSapisidHash,
  MODEL_HEADER_KEY,
  PROCESS_SESSION_HEADERS,
  PROCESS_SESSION_MODE_FALLBACKS,
  PROCESS_SESSION_URL,
  resolveClientModelId,
  resolveProcessSessionMode,
  SEND_REFUSED_SUFFIX,
  splitGeminiThoughtAndAnswer,
  UPLOAD_IMAGE_HEADERS,
  UPLOAD_IMAGE_URL,
} from "./protocol.js";

export const MAX_CONCURRENT_UPLOADS = 4;
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024; // 50 MB
export const REMOTE_FETCH_TIMEOUT_MS = 30000;
export const DEFAULT_QUIET_AFTER_CONTENT_MS = 45000;
export const DEFAULT_FIRST_RESPONSE_TIMEOUT_MS = 45000;
export const DEFAULT_THOUGHT_IDLE_TIMEOUT_MS = 60000;
export const DEFAULT_STREAM_TIMEOUT_MS = 600000;
export const DEFAULT_TURN_SETTLE_MS = 1500;
export const DEFAULT_HANDSHAKE_DELAY_MS = 150;
export const DEFAULT_POLL_CONNECT_TIMEOUT_MS = 15000;
export const DEFAULT_MAX_POLL_RECONNECTS = 5;
export const DEFAULT_RPC_STEP_TIMEOUT_MS = 30000;

function createStepTimeoutSignal(parentSignal, timeoutMs) {
  const effectiveTimeout =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_RPC_STEP_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason);
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      timedOut = true;
      const err = new Error(
        `Gemini RPC step timed out after ${Math.round(effectiveTimeout / 1000)} seconds`
      );
      err.status = 504;
      controller.abort(err);
    }
  }, effectiveTimeout);

  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut && !parentSignal?.aborted,
    cleanup: () => {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}

const STALE_SOCKET_ERROR_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function isTransientSocketError(err) {
  if (!err || typeof err !== "object") return false;
  const code = err.code || err.cause?.code;
  if (code && STALE_SOCKET_ERROR_CODES.has(String(code))) return true;
  const msg = `${err.message || ""} ${err.cause?.message || ""}`;
  return /socket hang up|ECONNRESET|EPIPE|UND_ERR_SOCKET|other side closed/i.test(msg);
}

/**
 * Extract complete WebChannel frames from a streamed text buffer.
 * Supports length-prefixed JSON chunks, multi-frame arrays (`[[3,["..."]],[4,["..."]]]`),
 * partial chunks across TCP packets, `noop`/`stop` control frames, and inline error arrays
 * such as `["er", null, ..., 1050]`.
 *
 * @param {string} buffer
 * @returns {{ frames: Array<{ id: string, raw: string }>, remaining: string }}
 */
export function extractWebChannelFrames(buffer) {
  const input = typeof buffer === "string" ? buffer : String(buffer || "");
  if (!input) return { frames: [], remaining: "" };

  const frames = [];
  let cursor = 0;
  const len = input.length;

  while (cursor < len) {
    const openIdx = input.indexOf("[", cursor);
    if (openIdx === -1) {
      const tail = input.slice(cursor);
      return {
        frames,
        remaining: tail.trim() ? tail : "",
      };
    }

    let depth = 0;
    let inString = false;
    let escaped = false;
    let closeIdx = -1;

    for (let i = openIdx; i < len; i += 1) {
      const ch = input[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "[") {
        depth += 1;
      } else if (ch === "]") {
        depth -= 1;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }

    if (closeIdx === -1) {
      return { frames, remaining: input.slice(openIdx) };
    }

    const slice = input.slice(openIdx, closeIdx + 1);
    cursor = closeIdx + 1;

    let parsed;
    try {
      parsed = JSON.parse(slice);
    } catch {
      cursor = openIdx + 1;
      continue;
    }

    if (!Array.isArray(parsed)) continue;

    for (const entry of parsed) {
      if (!Array.isArray(entry)) continue;
      const hasNumericId =
        entry.length >= 2 &&
        (typeof entry[0] === "number" || /^\d+$/.test(String(entry[0] ?? "")));

      if (hasNumericId) {
        const frameId = String(entry[0]);
        const inner = entry[1];
        if (typeof inner === "string") {
          frames.push({ id: frameId, raw: inner });
        } else if (Array.isArray(inner)) {
          if (inner.length === 1 && typeof inner[0] === "string") {
            frames.push({ id: frameId, raw: inner[0] });
          } else if (
            inner[0] === "noop" ||
            inner[0] === "stop" ||
            inner[0] === "close"
          ) {
            frames.push({ id: frameId, raw: String(inner[0]) });
          } else {
            frames.push({ id: frameId, raw: JSON.stringify(inner) });
          }
        } else if (inner !== null && inner !== undefined) {
          frames.push({ id: frameId, raw: JSON.stringify(inner) });
        }
      } else {
        frames.push({ id: "0", raw: JSON.stringify(entry) });
      }
    }
  }

  return { frames, remaining: "" };
}

/**
 * Compute an append-only delta between progressive Gemini snapshots without
 * re-emitting already-streamed content when Gemini normalizes/tweaks the
 * beginning of a snapshot mid-generation.
 *
 * @param {string} previous
 * @param {string} current
 * @returns {string}
 */
export function computeGeminiStreamDelta(previous, current) {
  const prev = typeof previous === "string" ? previous : "";
  const curr = typeof current === "string" ? current : "";
  if (!curr) return "";
  if (!prev) return curr;
  if (curr === prev || prev.startsWith(curr)) return "";
  if (curr.startsWith(prev)) return curr.slice(prev.length);

  const anchorLengths = [48, 32, 24, 16, 10];
  for (const anchorLen of anchorLengths) {
    if (prev.length < anchorLen) continue;
    const anchor = prev.slice(-anchorLen);
    const idx = curr.lastIndexOf(anchor);
    if (idx !== -1) {
      return curr.slice(idx + anchorLen);
    }
  }

  const minLen = Math.min(prev.length, curr.length);
  let lcp = 0;
  while (lcp < minLen && prev.charCodeAt(lcp) === curr.charCodeAt(lcp)) {
    lcp += 1;
  }
  if (lcp >= Math.floor(minLen * 0.5) && lcp > 0) {
    return curr.slice(lcp);
  }

  if (curr.length <= prev.length) {
    return "";
  }

  return curr.slice(prev.length);
}

export class ModelModeRefusedError extends Error {
  constructor(message, mode = undefined) {
    super(message);
    this.name = "ModelModeRefusedError";
    this.status = 400;
    this.code = "MODEL_MODE_REFUSED";
    this.refusedMode = mode;
  }
}

export function isTrustedGoogleUploadUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ""));
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "googleapis.com" || host.endsWith(".googleapis.com");
  } catch {
    return false;
  }
}

function randomRid() {
  let out = "";
  for (let i = 0; i < 5; i += 1) {
    out += Math.floor(Math.random() * 10);
  }
  return out;
}

function sleep(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = signal
      ? () => {
          clearTimeout(timer);
          reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
        }
      : null;
    if (onAbort) signal.addEventListener("abort", onAbort, { once: true });
  });
}

class AsyncQueue {
  constructor() {
    this.items = [];
    this.waiters = [];
  }

  push(item) {
    if (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter.resolve(item);
    } else {
      this.items.push(item);
    }
  }

  get(timeoutMs = null, signal = undefined) {
    if (this.items.length > 0) {
      return Promise.resolve(this.items.shift());
    }
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError")
      );
    }
    return new Promise((resolve, reject) => {
      let timer = null;
      const waiter = {
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };
      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        cleanup();
        reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
      };
      const cleanup = () => {
        if (timer !== null) clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      if (timeoutMs !== null && timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
          cleanup();
          const err = new Error("QUEUE_TIMEOUT");
          err.code = "QUEUE_TIMEOUT";
          reject(err);
        }, Math.max(1, timeoutMs));
      }
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }
}

const MIME_DEFAULT_EXT = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/avif": "avif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/x-matroska": "mkv",
  "video/x-msvideo": "avi",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "text/tab-separated-values": "tsv",
  "application/json": "json",
  "application/xml": "xml",
  "text/html": "html",
  "text/javascript": "js",
  "text/x-python": "py",
};

function defaultAttachmentName(mimeType, index = 1) {
  const cleanMime = String(mimeType || "application/octet-stream")
    .split(";")[0]
    .trim()
    .toLowerCase();
  let ext = MIME_DEFAULT_EXT[cleanMime];
  if (!ext) {
    const slashIdx = cleanMime.indexOf("/");
    if (slashIdx !== -1) {
      ext = cleanMime
        .slice(slashIdx + 1)
        .replace(/\+.*$/, "")
        .replace(/[^a-z0-9]/g, "")
        .slice(0, 8);
    }
  }
  const safeExt = ext || "bin";
  if (cleanMime.startsWith("image/")) return `image_${index}.${safeExt}`;
  if (cleanMime.startsWith("video/")) return `video_${index}.${safeExt}`;
  if (cleanMime.startsWith("audio/")) return `audio_${index}.${safeExt}`;
  if (cleanMime === "application/pdf") return `document_${index}.pdf`;
  return `attachment_${index}.${safeExt}`;
}

function parseDataUrlToBytes(url, index = 1, fallbackName = null, fallbackMime = null) {
  const str = String(url || "").trim();
  const dataMatch = /^data:([^;,]+)(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(str);
  if (dataMatch) {
    const rawMime = dataMatch[1].trim().toLowerCase() || fallbackMime || "application/octet-stream";
    const mimeType =
      rawMime === "application/octet-stream" && fallbackName
        ? inferMimeTypeFromName(fallbackName, rawMime)
        : rawMime;
    const name = fallbackName || defaultAttachmentName(mimeType, index);
    return {
      bytes: Buffer.from(dataMatch[2], "base64"),
      name,
      mimeType,
    };
  }
  return null;
}

function isPrivateIp(ip) {
  if (!ip) return true;
  const lower = String(ip).toLowerCase();
  if (
    lower === "::1" ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("fe80")
  ) {
    return true;
  }
  const v4 = lower.includes(".") ? lower.split(":").pop() : lower;
  const parts = v4.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) {
    return lower.includes(":") ? false : true;
  }
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function resolvePinnedIps(hostname) {
  if (!hostname || BLOCKED_HOSTS.has(hostname.toLowerCase())) return null;
  try {
    const records = await lookup(hostname, { all: true });
    if (!records.length || records.some((r) => isPrivateIp(r.address))) return null;
    return records;
  } catch {
    return null;
  }
}

export async function fetchRemoteAttachment(
  rawUrl,
  { signal, timeoutMs = REMOTE_FETCH_TIMEOUT_MS, maxBytes = MAX_ATTACHMENT_BYTES } = {}
) {
  if (!rawUrl || (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://"))) {
    return null;
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return null;
  }
  const pinnedIps = await resolvePinnedIps(parsedUrl.hostname);
  if (!pinnedIps) return null;

  const controller = new AbortController();
  const timeout = signal ? null : setTimeout(() => controller.abort(), timeoutMs);
  const fetchSignal = signal || controller.signal;

  const dispatcher = new Agent({
    connect: {
      lookup: (_h, _o, cb) =>
        cb(null, [{ address: pinnedIps[0].address, family: pinnedIps[0].family }]),
    },
  });

  try {
    const response = await fetch(rawUrl, {
      signal: fetchSignal,
      redirect: "manual",
      dispatcher,
    });
    if (!response.ok || !response.body) return null;

    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        return null;
      }
      chunks.push(value);
    }

    const bytes = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    const headerContentType = String(response.headers.get("content-type") || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    const rawPathname = decodeURIComponent(parsedUrl.pathname || "");
    const basename = rawPathname.split("/").filter(Boolean).pop() || "";
    const safeBasename = /^[a-zA-Z0-9._-]{1,120}$/.test(basename) ? basename : null;
    const mimeType =
      headerContentType && headerContentType !== "application/octet-stream"
        ? headerContentType
        : inferMimeTypeFromName(safeBasename || "", headerContentType || "application/octet-stream");

    return {
      bytes,
      mimeType,
      name: safeBasename,
    };
  } catch {
    return null;
  } finally {
    if (timeout) clearTimeout(timeout);
    dispatcher.close().catch(() => {});
  }
}

function normalizeAudioMime(format) {
  const clean = String(format || "wav").trim().toLowerCase().replace(/^\./, "");
  if (clean === "mp3" || clean === "mpeg") return "audio/mpeg";
  if (clean === "wav") return "audio/wav";
  if (clean === "ogg" || clean === "opus") return "audio/ogg";
  if (clean === "m4a" || clean === "mp4") return "audio/mp4";
  if (clean === "aac") return "audio/aac";
  if (clean === "flac") return "audio/flac";
  return `audio/${clean || "wav"}`;
}

function normalizeVideoMime(format) {
  const clean = String(format || "mp4").trim().toLowerCase().replace(/^\./, "");
  if (clean === "mp4") return "video/mp4";
  if (clean === "webm") return "video/webm";
  if (clean === "mov" || clean === "quicktime") return "video/quicktime";
  if (clean === "mkv") return "video/x-matroska";
  if (clean === "avi") return "video/x-msvideo";
  return `video/${clean || "mp4"}`;
}

/**
 * Extract multimodal attachments (images, PDFs, text/code files, audio, video)
 * from OpenAI, Claude, Responses, and Vercel AI SDK shaped `messages[]`.
 */
export function extractAttachmentsFromMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const attachments = [];

  for (const msg of messages) {
    if (!msg) continue;
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== "object") continue;

        // 1. Images
        if (part.type === "image_url") {
          const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
          if (url) {
            attachments.push({
              url,
              name: part.image_url?.name || part.image_url?.filename || null,
              mimeType: part.image_url?.mime_type || null,
            });
          }
        } else if (part.type === "input_image") {
          const url =
            typeof part.image_url === "string"
              ? part.image_url
              : part.image_url?.url || part.url;
          if (url) {
            attachments.push({
              url,
              name: part.filename || part.name || null,
              mimeType: part.mime_type || null,
            });
          }
        } else if (part.type === "image") {
          if (part.source?.type === "base64" && part.source?.data) {
            const mediaType = part.source.media_type || "image/png";
            attachments.push({
              url: `data:${mediaType};base64,${part.source.data}`,
              name: part.name || null,
              mimeType: mediaType,
            });
          } else if (part.source?.type === "url" && part.source?.url) {
            attachments.push({
              url: part.source.url,
              name: part.name || null,
              mimeType: part.source.media_type || null,
            });
          } else if (typeof part.url === "string" && part.url) {
            attachments.push({
              url: part.url,
              name: part.name || null,
              mimeType: part.mime_type || null,
            });
          }
        }

        // 2. Files / PDFs / Documents
        else if (part.type === "file" && part.file && typeof part.file === "object") {
          const f = part.file;
          const filename = f.filename || f.name || null;
          const mimeType =
            f.mime_type || f.mimeType || (filename ? inferMimeTypeFromName(filename, null) : null);
          const rawData = f.file_data || f.data || null;
          const rawUrl = f.file_url || f.url || null;
          if (typeof rawData === "string" && rawData) {
            const dataUrl = rawData.startsWith("data:")
              ? rawData
              : `data:${mimeType || "application/pdf"};base64,${rawData}`;
            attachments.push({ url: dataUrl, name: filename, mimeType });
          } else if (typeof rawUrl === "string" && rawUrl) {
            attachments.push({ url: rawUrl, name: filename, mimeType });
          }
        } else if (part.type === "input_file") {
          const filename = part.filename || part.name || null;
          const mimeType =
            part.mime_type ||
            part.mimeType ||
            (filename ? inferMimeTypeFromName(filename, null) : null);
          if (typeof part.file_data === "string" && part.file_data) {
            const dataUrl = part.file_data.startsWith("data:")
              ? part.file_data
              : `data:${mimeType || "application/pdf"};base64,${part.file_data}`;
            attachments.push({ url: dataUrl, name: filename, mimeType });
          } else if (typeof part.file_url === "string" && part.file_url) {
            attachments.push({ url: part.file_url, name: filename, mimeType });
          }
        } else if (part.type === "document") {
          const title = part.title || part.name || part.filename || null;
          if (part.source?.type === "base64" && part.source?.data) {
            const mediaType =
              part.source.media_type ||
              (title ? inferMimeTypeFromName(title, "application/pdf") : "application/pdf");
            attachments.push({
              url: `data:${mediaType};base64,${part.source.data}`,
              name: title,
              mimeType: mediaType,
            });
          } else if (part.source?.type === "url" && part.source?.url) {
            attachments.push({
              url: part.source.url,
              name: title,
              mimeType: part.source.media_type || null,
            });
          } else if (part.source?.type === "text" && typeof part.source?.data === "string") {
            const mediaType = part.source.media_type || "text/plain";
            attachments.push({
              bytes: Buffer.from(part.source.data, "utf8"),
              name: title || "document.txt",
              mimeType: mediaType,
            });
          }
        } else if (part.type === "file_url") {
          const url = typeof part.file_url === "string" ? part.file_url : part.file_url?.url;
          if (url) {
            attachments.push({
              url,
              name: part.file_url?.name || part.file_url?.filename || part.name || null,
              mimeType: part.file_url?.mime_type || part.mime_type || null,
            });
          }
        }

        // 3. Video
        else if (part.type === "video_url") {
          const url = typeof part.video_url === "string" ? part.video_url : part.video_url?.url;
          if (url) {
            attachments.push({
              url,
              name: part.video_url?.name || part.video_url?.filename || part.name || null,
              mimeType: part.video_url?.mime_type || part.mime_type || "video/mp4",
            });
          }
        } else if (part.type === "input_video") {
          const filename = part.filename || part.name || null;
          const mimeType = part.mime_type || (part.format ? normalizeVideoMime(part.format) : "video/mp4");
          const rawUrl =
            typeof part.video_url === "string"
              ? part.video_url
              : part.video_url?.url || part.url || null;
          if (rawUrl) {
            attachments.push({ url: rawUrl, name: filename, mimeType });
          } else if (typeof part.data === "string" && part.data) {
            const dataUrl = part.data.startsWith("data:")
              ? part.data
              : `data:${mimeType};base64,${part.data}`;
            attachments.push({ url: dataUrl, name: filename, mimeType });
          }
        } else if (part.type === "video") {
          const filename = part.name || part.filename || null;
          if (part.source?.type === "base64" && part.source?.data) {
            const mediaType = part.source.media_type || "video/mp4";
            attachments.push({
              url: `data:${mediaType};base64,${part.source.data}`,
              name: filename,
              mimeType: mediaType,
            });
          } else if (part.source?.type === "url" && part.source?.url) {
            attachments.push({
              url: part.source.url,
              name: filename,
              mimeType: part.source.media_type || "video/mp4",
            });
          }
        }

        // 4. Audio
        else if (part.type === "input_audio" && part.input_audio?.data) {
          const mimeType = normalizeAudioMime(part.input_audio.format);
          const rawData = part.input_audio.data;
          const dataUrl = rawData.startsWith("data:")
            ? rawData
            : `data:${mimeType};base64,${rawData}`;
          attachments.push({
            url: dataUrl,
            name: part.input_audio.name || part.input_audio.filename || null,
            mimeType,
          });
        } else if (part.type === "audio_url") {
          const url = typeof part.audio_url === "string" ? part.audio_url : part.audio_url?.url;
          if (url) {
            attachments.push({
              url,
              name: part.audio_url?.name || part.audio_url?.filename || part.name || null,
              mimeType: part.audio_url?.mime_type || part.mime_type || null,
            });
          }
        }
      }
    }

    // Legacy `msg.images[]`
    if (Array.isArray(msg.images)) {
      for (const img of msg.images) {
        if (typeof img === "string") {
          attachments.push({ url: img, name: null, mimeType: null });
        } else if (img?.url) {
          attachments.push({
            url: img.url,
            name: img.name || null,
            mimeType: img.mimeType || img.contentType || null,
          });
        }
      }
    }

    // Vercel AI SDK `msg.attachments[]` & `msg.experimental_attachments[]`
    for (const list of [msg.attachments, msg.experimental_attachments]) {
      if (!Array.isArray(list)) continue;
      for (const att of list) {
        if (!att || typeof att !== "object") continue;
        if (typeof att.url === "string" && att.url) {
          attachments.push({
            url: att.url,
            name: att.name || att.filename || null,
            mimeType: att.contentType || att.mimeType || null,
          });
        }
      }
    }
  }

  return attachments;
}

// Backward-compatible alias
export const extractImagesFromMessages = extractAttachmentsFromMessages;

async function resolveAttachmentBytes(item, index, _proxyOptions, signal) {
  if (Buffer.isBuffer(item)) {
    return { bytes: item, name: `image_${index}.png`, mimeType: "image/png" };
  }
  if (item?.bytes && Buffer.isBuffer(item.bytes)) {
    const mimeType =
      item.mimeType || inferMimeTypeFromName(item.name || "", "application/octet-stream");
    return {
      bytes: item.bytes,
      name: item.name || defaultAttachmentName(mimeType, index),
      mimeType,
    };
  }
  const url = typeof item === "string" ? item : item?.url;
  if (!url) return null;

  const explicitName = typeof item === "object" ? item?.name || null : null;
  const explicitMime = typeof item === "object" ? item?.mimeType || null : null;

  const fromData = parseDataUrlToBytes(url, index, explicitName, explicitMime);
  if (fromData) {
    return fromData;
  }

  if (/^https?:\/\//i.test(url)) {
    // Try magic-byte image fetcher first if no explicit non-image MIME was declared
    if (!explicitMime || explicitMime.toLowerCase().startsWith("image/")) {
      const fetchedImg = await fetchImageAsBase64(url, { signal });
      if (fetchedImg?.url) {
        const decoded = parseDataUrlToBytes(
          fetchedImg.url,
          index,
          explicitName,
          fetchedImg.mimeType
        );
        if (decoded) return decoded;
      }
    }

    const remote = await fetchRemoteAttachment(url, { signal });
    if (!remote?.bytes || remote.bytes.length === 0) {
      const err = new Error(`Rejected or invalid remote image URL / attachment: ${url}`);
      err.status = 400;
      throw err;
    }
    const mimeType = explicitMime || remote.mimeType || "application/octet-stream";
    return {
      bytes: remote.bytes,
      name: explicitName || remote.name || defaultAttachmentName(mimeType, index),
      mimeType,
    };
  }

  // Raw base64 fallback
  const fallbackMime =
    explicitMime || (explicitName ? inferMimeTypeFromName(explicitName, "image/png") : "image/png");
  return {
    bytes: Buffer.from(String(url), "base64"),
    name: explicitName || defaultAttachmentName(fallbackMime, index),
    mimeType: fallbackMime,
  };
}

/**
 * Upload one or more multimodal attachments (images, PDFs, documents, audio, video)
 * to `https://content-push.googleapis.com/upload/` using Google's 4-step resumable protocol.
 */
export async function uploadGeminiAttachments(
  attachments,
  {
    pushId = DEFAULT_UPLOAD_PUSH_ID,
    cookieHeader = "",
    proxyOptions = null,
    signal = undefined,
  } = {}
) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];

  const results = new Array(attachments.length);
  let nextIndex = 0;

  async function uploadSingle(item, idx) {
    const resolved = await resolveAttachmentBytes(item, idx + 1, proxyOptions, signal);
    if (!resolved || !resolved.bytes || resolved.bytes.length === 0) return null;
    const { bytes, name, mimeType } = resolved;

    const baseUploadHeaders = {
      ...UPLOAD_IMAGE_HEADERS,
      "push-id": pushId || DEFAULT_UPLOAD_PUSH_ID,
      "x-goog-upload-header-content-length": String(bytes.length),
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
    };

    // 1. OPTIONS start preflight
    const optStart = await geminiWebFetch(
      UPLOAD_IMAGE_URL,
      { method: "OPTIONS", headers: baseUploadHeaders, signal },
      proxyOptions
    );
    if (!optStart.ok) {
      throw new Error(`Gemini attachment upload preflight failed (HTTP ${optStart.status})`);
    }

    // 2. POST start -> X-Goog-Upload-Url
    const startHeaders = {
      ...baseUploadHeaders,
      size: String(bytes.length),
      "x-goog-upload-command": "start",
    };
    const startRes = await geminiWebFetch(
      UPLOAD_IMAGE_URL,
      {
        method: "POST",
        headers: startHeaders,
        body: name ? `File name: ${name}` : undefined,
        signal,
      },
      proxyOptions
    );
    if (!startRes.ok) {
      throw new Error(`Gemini attachment upload start failed (HTTP ${startRes.status})`);
    }
    const uploadUrl =
      startRes.headers.get("x-goog-upload-url") ||
      startRes.headers.get("X-Goog-Upload-Url");
    if (!uploadUrl) {
      throw new Error("Gemini upload did not return an upload URL");
    }
    if (!isTrustedGoogleUploadUrl(uploadUrl)) {
      const err = new Error(`Untrusted Gemini upload URL host: ${uploadUrl}`);
      err.status = 502;
      throw err;
    }

    // 3. OPTIONS on uploadUrl
    const optUpload = await geminiWebFetch(
      uploadUrl,
      { method: "OPTIONS", headers: startHeaders, signal },
      proxyOptions
    );
    if (!optUpload.ok) {
      throw new Error(`Gemini upload URL preflight failed (HTTP ${optUpload.status})`);
    }

    // 4. POST upload, finalize
    const finalizeHeaders = {
      ...startHeaders,
      "x-goog-upload-command": "upload, finalize",
      "x-goog-upload-offset": "0",
    };
    const finalizeRes = await geminiWebFetch(
      uploadUrl,
      {
        method: "POST",
        headers: finalizeHeaders,
        body: bytes,
        signal,
      },
      proxyOptions
    );
    if (!finalizeRes.ok) {
      throw new Error(`Gemini attachment upload finalize failed (HTTP ${finalizeRes.status})`);
    }
    const identifier = (await finalizeRes.text()).trim();
    if (!identifier) {
      throw new Error("Gemini upload returned an empty identifier");
    }

    const normalizedMime = String(mimeType || inferMimeTypeFromName(name, "application/octet-stream"));
    return {
      url: identifier,
      name,
      mimeType: normalizedMime,
      uuid: crypto.randomUUID(),
      kind: normalizedMime.toLowerCase().startsWith("image/") ? 1 : 3,
    };
  }

  async function worker() {
    while (nextIndex < attachments.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await uploadSingle(attachments[current], current);
    }
  }

  const concurrency = Math.min(MAX_CONCURRENT_UPLOADS, attachments.length);
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results.filter(Boolean);
}

// Backward-compatible alias
export const uploadGeminiImages = uploadGeminiAttachments;

async function iterateStreamChunks(body, onTextChunk, signal = undefined) {
  if (!body) return;
  const decoder = new TextDecoder("utf-8");
  if (typeof body.getReader === "function") {
    const reader = body.getReader();
    const cancelReader = () => {
      try {
        Promise.resolve(reader.cancel()).catch(() => {});
      } catch {
        /* ignore cancel errors */
      }
    };
    const onAbort = () => cancelReader();
    if (signal) {
      if (signal.aborted) {
        cancelReader();
        try {
          reader.releaseLock();
        } catch {
          /* ignore */
        }
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    let errored = false;
    try {
      while (true) {
        if (signal?.aborted) {
          errored = true;
          break;
        }
        const { done, value } = await reader.read();
        if (done) break;
        const text = typeof value === "string" ? value : decoder.decode(value, { stream: true });
        if (text) onTextChunk(text);
      }
      if (!errored && !signal?.aborted) {
        const tail = decoder.decode();
        if (tail) onTextChunk(tail);
      }
    } catch (err) {
      errored = true;
      cancelReader();
      throw err;
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort);
      if (errored || signal?.aborted) {
        cancelReader();
      }
      try {
        reader.releaseLock();
      } catch {
        /* ignore */
      }
    }
    return;
  }

  if (Symbol.asyncIterator in Object(body)) {
    try {
      for await (const chunk of body) {
        if (signal?.aborted) {
          await body.return?.().catch(() => {});
          break;
        }
        const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        if (text) onTextChunk(text);
      }
      if (!signal?.aborted) {
        const tail = decoder.decode();
        if (tail) onTextChunk(tail);
      }
    } catch (err) {
      await body.return?.().catch(() => {});
      throw err;
    }
  }
}

/**
 * Run a single WebChannel `processSession` turn (4 steps):
 * 1. `POST processSession?count=0` -> `X-HTTP-Session-Id` (`gsession`) + `["c","<SID>"]`
 * 2. Open long-poll `GET processSession?RID=rpc&AID=0` on an **isolated** HTTP dispatcher
 * 3. `POST processSession?AID=0&ofs=0` (protobuf setup)
 * 4. `POST processSession?AID=2&ofs=1` (protobuf message)
 *
 * Yields `{ type: "snapshot", snapshot }` and `{ type: "ids", ids }`.
 */
export async function* runProcessSessionTurn({
  state,
  prompt,
  model,
  modeOverride = undefined,
  conversation = null,
  temporary = false,
  language = "en",
  uploads = null,
  thinkingLevelId = null,
  expandedThinking = false,
  authUser = null,
  proxyOptions = null,
  signal = undefined,
  firstResponseTimeoutMs = DEFAULT_FIRST_RESPONSE_TIMEOUT_MS,
  thoughtIdleTimeoutMs = DEFAULT_THOUGHT_IDLE_TIMEOUT_MS,
  streamTimeoutMs = DEFAULT_STREAM_TIMEOUT_MS,
  quietAfterContentMs = DEFAULT_QUIET_AFTER_CONTENT_MS,
  turnSettleMs = DEFAULT_TURN_SETTLE_MS,
  handshakeDelayMs = DEFAULT_HANDSHAKE_DELAY_MS,
  pollConnectTimeoutMs = DEFAULT_POLL_CONNECT_TIMEOUT_MS,
  maxPollReconnects = DEFAULT_MAX_POLL_RECONNECTS,
  rpcStepTimeoutMs = DEFAULT_RPC_STEP_TIMEOUT_MS,
} = {}) {
  const cookieHeader = serializeCookieMap(state.cookieMap);
  const requestUuid = crypto.randomUUID().toUpperCase();
  const mode =
    modeOverride !== undefined
      ? modeOverride
      : resolveProcessSessionMode(model, state.accountModels);
  const clientModelId = resolveClientModelId(model, state.accountModels);

  const modelHeaders = getModelHeaders(model, state.accountModels);
  let capacity = 1;
  let capacityField = 12;
  const rawJspb = modelHeaders?.[MODEL_HEADER_KEY];
  if (typeof rawJspb === "string" && rawJspb.trim().startsWith("[")) {
    try {
      const parsedJspb = JSON.parse(rawJspb);
      if (Array.isArray(parsedJspb)) {
        if (Number.isInteger(parsedJspb[12])) {
          capacity = parsedJspb[12];
          capacityField = 13;
        } else if (Number.isInteger(parsedJspb[11])) {
          capacity = parsedJspb[11];
          capacityField = 12;
        }
      }
    } catch {
      /* keep default capacity */
    }
  }

  const binaryModelHeaders = buildModelExtensionBinHeaders({
    clientModelId,
    language,
    capacity,
    capacityField,
    mode,
    thinkingLevelId,
    expandedThinking,
    requestUuid,
    bl: state?.bl,
  });

  const apiHeaders = {
    ...PROCESS_SESSION_HEADERS,
    cookie: cookieHeader,
    ...binaryModelHeaders,
  };
  if (authUser !== null && authUser !== undefined && authUser !== "" && authUser !== 0 && authUser !== "0") {
    apiHeaders["x-goog-authuser"] = String(authUser);
  }

  const authorization = makeSapisidHash(state.cookieMap);
  const serverToken = state.serverToken || state.snlm0e;
  const apiKey = state.apiKey;
  if (!authorization || !serverToken || !apiKey) {
    throw new ChannelAuthError(
      "Gemini channel bootstrap is incomplete; reload the signed-in page so the server token and API key can be read"
    );
  }

  const httpHeaders = [
    `Authorization:${authorization}`,
    `X-Goog-AuthUser:${apiHeaders["x-goog-authuser"] || "0"}`,
    `X-Goog-Api-Key:${apiKey}`,
    `X-Server-Token:${serverToken}`,
    "X-WebChannel-Content-Type:application/x-protobuf",
    ...Object.entries(binaryModelHeaders).map(([name, value]) => `${name}:${value}`),
  ].join("\r\n");

  const createParams = new URLSearchParams({
    VER: "8",
    RID: randomRid(),
    CVER: "22",
    "X-HTTP-Session-Id": "gsessionid",
    zx: `${randomRid()}q`,
    t: "1",
    $httpHeaders: httpHeaders,
  });
  const createUrl = `${PROCESS_SESSION_URL}?${createParams.toString()}`;

  let createRes = null;
  for (let createAttempt = 0; createAttempt <= 1; createAttempt += 1) {
    const attemptParams =
      createAttempt === 0
        ? createParams
        : new URLSearchParams({
            VER: "8",
            RID: randomRid(),
            CVER: "22",
            "X-HTTP-Session-Id": "gsessionid",
            zx: `${randomRid()}q`,
            t: "1",
            $httpHeaders: httpHeaders,
          });
    const attemptUrl =
      createAttempt === 0
        ? createUrl
        : `${PROCESS_SESSION_URL}?${attemptParams.toString()}`;
    const step = createStepTimeoutSignal(signal, rpcStepTimeoutMs);
    try {
      createRes = await geminiWebFetch(
        attemptUrl,
        {
          method: "POST",
          headers: apiHeaders,
          body: "count=0",
          signal: step.signal,
        },
        proxyOptions
      );
      break;
    } catch (err) {
      if (step.wasTimedOut()) {
        const timeoutErr = new Error(
          `Gemini processSession create timed out after ${Math.round(rpcStepTimeoutMs / 1000)} seconds`
        );
        timeoutErr.status = 504;
        throw timeoutErr;
      }
      if (
        createAttempt === 0 &&
        !signal?.aborted &&
        isTransientSocketError(err)
      ) {
        continue;
      }
      throw err;
    } finally {
      step.cleanup();
    }
  }

  if (createRes.status === 401 || createRes.status === 403) {
    throw new ChannelAuthError(`Gemini rejected the channel credentials (HTTP ${createRes.status})`);
  }
  await applyResponseSetCookies(state, createRes.headers).catch(() => {});
  const createBody = await createRes.text();
  if (!createRes.ok) {
    const errCode = extractGeminiErrorCode(createBody);
    if (errCode !== null) throw createGeminiErrorFromCode(errCode, model);
    const err = new Error(`Gemini processSession create returned HTTP ${createRes.status}`);
    err.status = createRes.status;
    throw err;
  }

  const gsession =
    createRes.headers.get("x-http-session-id") ||
    createRes.headers.get("X-HTTP-Session-Id");
  const channelMatch = /\["c","([^"]+)/.exec(createBody);
  const channel = channelMatch?.[1] || null;
  if (!gsession || !channel) {
    const errCode = extractGeminiErrorCode(createBody);
    if (errCode !== null) throw createGeminiErrorFromCode(errCode, model);
    throw new Error(`Gemini did not open a chat channel: ${createBody.trim().slice(0, 200)}`);
  }

  const frames = new AsyncQueue();
  const pollAbortController = new AbortController();
  const onParentAbort = () => pollAbortController.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) pollAbortController.abort(signal.reason);
    else signal.addEventListener("abort", onParentAbort, { once: true });
  }

  let pollResponse = null;
  let lastAckedAid = 0;
  let sawCompletePayload = false;
  let sawServerStop = false;
  let resolvePollConnected;
  const pollConnectedPromise = new Promise((resolve) => {
    resolvePollConnected = resolve;
  });
  let connectedSignaled = false;
  const signalPollConnected = () => {
    if (!connectedSignaled) {
      connectedSignaled = true;
      resolvePollConnected();
    }
  };

  const pollTask = (async () => {
    const maxAttempts = Math.max(
      0,
      Number.isFinite(maxPollReconnects) ? maxPollReconnects : DEFAULT_MAX_POLL_RECONNECTS
    );
    for (let pollAttempt = 0; pollAttempt <= maxAttempts; pollAttempt += 1) {
      if (pollAbortController.signal.aborted || sawCompletePayload || sawServerStop) {
        break;
      }
      const pollParams = new URLSearchParams({
        gsessionid: gsession,
        VER: "8",
        RID: "rpc",
        SID: channel,
        AID: String(Math.max(0, lastAckedAid)),
        CI: "0",
        TYPE: "xmlhttp",
        zx: `${randomRid()}p`,
        t: "1",
      });
      const pollUrl = `${PROCESS_SESSION_URL}?${pollParams.toString()}`;
      let buffer = "";
      let shouldReconnect = false;

      try {
        // CRITICAL: isolated: true ensures the long-poll GET runs on its own
        // dedicated connection and never shares a socket/pool with POST AID=0/AID=2.
        pollResponse = await geminiWebFetch(
          pollUrl,
          {
            method: "GET",
            headers: apiHeaders,
            signal: pollAbortController.signal,
            isolated: true,
          },
          proxyOptions
        );
        signalPollConnected();
        if (pollResponse?.headers) {
          await applyResponseSetCookies(state, pollResponse.headers).catch(() => {});
        }

        if (pollResponse.status === 401 || pollResponse.status === 403) {
          frames.push(new ChannelAuthError(`Gemini poll rejected credentials (HTTP ${pollResponse.status})`));
          return;
        }
        if (!pollResponse.ok) {
          if (pollAttempt > 0 && pollResponse.status === 400 && lastAckedAid > 0) {
            frames.push({ id: "eof", raw: "close" });
            return;
          }
          const errText = await pollResponse.text().catch(() => "");
          const code = extractGeminiErrorCode(errText);
          if (code !== null) {
            frames.push(createGeminiErrorFromCode(code, model));
            return;
          }
          const err = new Error(`Gemini long-poll returned HTTP ${pollResponse.status}`);
          err.status = pollResponse.status;
          frames.push(err);
          return;
        }

        const drainBuffer = () => {
          const { frames: parsedFrames, remaining } = extractWebChannelFrames(buffer);
          buffer = remaining;
          for (const frameItem of parsedFrames) {
            const numericId = Number.parseInt(frameItem.id, 10);
            if (Number.isFinite(numericId) && numericId > lastAckedAid) {
              lastAckedAid = numericId;
            }
            const rawStr = frameItem.raw || "";
            if (rawStr === "stop" || rawStr === "close") {
              sawServerStop = true;
            } else if (
              rawStr &&
              rawStr !== "noop" &&
              !rawStr.startsWith("{") &&
              !rawStr.startsWith("[")
            ) {
              try {
                const decoded = Buffer.from(rawStr, "base64");
                if (pbIntAt(decoded, FRAME_COMPLETE_PATH) === 1) {
                  sawCompletePayload = true;
                }
              } catch {
                /* ignore non-base64 frame for completion sniff */
              }
            }
            frames.push(frameItem);
          }
        };

        if (pollResponse.body) {
          await iterateStreamChunks(
            pollResponse.body,
            (chunk) => {
              buffer += chunk;
              drainBuffer();
            },
            pollAbortController.signal
          );
        } else if (typeof pollResponse.text === "function") {
          buffer += await pollResponse.text();
          drainBuffer();
        }

        const trailingCode = buffer ? extractGeminiErrorCode(buffer) : null;
        if (trailingCode !== null) {
          frames.push(createGeminiErrorFromCode(trailingCode, model));
          return;
        }

        if (
          !pollAbortController.signal.aborted &&
          !sawCompletePayload &&
          !sawServerStop &&
          pollAttempt < maxAttempts
        ) {
          shouldReconnect = true;
        } else {
          frames.push({ id: "eof", raw: "close" });
        }
      } catch (error) {
        signalPollConnected();
        if (pollResponse?.headers) {
          await applyResponseSetCookies(state, pollResponse.headers).catch(() => {});
        }
        if (!pollAbortController.signal.aborted) {
          frames.push(error instanceof Error ? error : new Error(String(error)));
        }
        return;
      } finally {
        await closeIsolatedResponse(pollResponse);
        pollResponse = null;
      }

      if (!shouldReconnect) {
        return;
      }
    }
    frames.push({ id: "eof", raw: "close" });
  })();

  async function send(aid, offset, payloadBuffer) {
    const sendParams = new URLSearchParams({
      VER: "8",
      gsessionid: gsession,
      SID: channel,
      RID: randomRid(),
      AID: String(aid),
      zx: `${randomRid()}z`,
      t: "1",
    });
    const sendUrl = `${PROCESS_SESSION_URL}?${sendParams.toString()}`;
    const bodyData = new URLSearchParams({
      count: "1",
      ofs: String(offset),
      req0___data__: Buffer.from(payloadBuffer).toString("base64"),
    }).toString();

    const step = createStepTimeoutSignal(signal, rpcStepTimeoutMs);
    let res;
    try {
      res = await geminiWebFetch(
        sendUrl,
        {
          method: "POST",
          headers: apiHeaders,
          body: bodyData,
          signal: step.signal,
        },
        proxyOptions
      );
    } catch (err) {
      if (step.wasTimedOut()) {
        const timeoutErr = new Error(
          `Gemini send AID=${aid} timed out after ${Math.round(rpcStepTimeoutMs / 1000)} seconds`
        );
        timeoutErr.status = 504;
        throw timeoutErr;
      }
      throw err;
    } finally {
      step.cleanup();
    }
    if (res.status === 401 || res.status === 403) {
      throw new ChannelAuthError(`Gemini send AID=${aid} rejected credentials (HTTP ${res.status})`);
    }
    await applyResponseSetCookies(state, res.headers).catch(() => {});
    const text = (await res.text()).trim();
    if (!res.ok) {
      const code = extractGeminiErrorCode(text);
      if (code !== null) throw createGeminiErrorFromCode(code, model);
      const err = new Error(`Gemini send AID=${aid} failed with HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const code = extractGeminiErrorCode(text);
    if (code !== null) throw createGeminiErrorFromCode(code, model);
    return text;
  }

  try {
    // Wait for long-poll GET to connect and receive response headers (up to pollConnectTimeoutMs)
    // before posting AID=0 setup so high-latency proxies never race the 150ms settle delay.
    const connectWaitMs =
      pollConnectTimeoutMs !== null && pollConnectTimeoutMs !== undefined
        ? pollConnectTimeoutMs
        : DEFAULT_POLL_CONNECT_TIMEOUT_MS;
    await Promise.race([pollConnectedPromise, sleep(connectWaitMs, signal)]);
    if (handshakeDelayMs > 0) {
      await sleep(handshakeDelayMs, signal);
    }

    const normalizedUploads =
      Array.isArray(uploads) && uploads.length > 0
        ? uploads.map((u, idx) => normalizeUploadEntry(u, idx + 1)).filter(Boolean)
        : null;
    const setupPayload = buildProcessSessionSetup({
      requestUuid,
      clientModelId,
      mode,
      thinkingLevelId,
      language,
      expandedThinking,
      uploads: normalizedUploads,
      conversation,
      temporary,
    });
    await send("0", 0, setupPayload);

    if (handshakeDelayMs > 0) {
      await sleep(handshakeDelayMs, signal);
    }

    const messagePayload = buildProcessSessionMessage({
      prompt,
      conversation,
      uploads: normalizedUploads,
    });
    const sendReply = await send("2", 1, messagePayload);
    if (sendReply.endsWith(SEND_REFUSED_SUFFIX)) {
      throw new ModelModeRefusedError(
        `Gemini refused the turn for this model (${sendReply}); the account does not accept that model mode`,
        mode
      );
    }

    const ids = {};
    let lastSnapshot = "";
    let lastThoughtSnapshot = "";
    let lastProgressAt = Date.now();
    const deadline =
      streamTimeoutMs !== null && streamTimeoutMs !== undefined && Number.isFinite(streamTimeoutMs)
        ? Date.now() + streamTimeoutMs
        : null;
    const firstResponseDeadline =
      firstResponseTimeoutMs !== null &&
      firstResponseTimeoutMs !== undefined &&
      Number.isFinite(firstResponseTimeoutMs) &&
      firstResponseTimeoutMs > 0
        ? Date.now() + firstResponseTimeoutMs
        : null;

    while (true) {
      // Fail over quickly (`firstResponseTimeoutMs`) if Google stalls before emitting
      // any thought or answer text. Bound pauses between thought chunks by
      // `thoughtIdleTimeoutMs` so dead thinking turns do not hang 10 minutes, and
      // switch to `quietAfterContentMs` after answer text starts.
      let timeoutMs = null;
      const remainingStreamMs = deadline !== null ? Math.max(1, deadline - Date.now()) : null;
      if (lastSnapshot) {
        timeoutMs =
          remainingStreamMs !== null
            ? Math.min(quietAfterContentMs, remainingStreamMs)
            : quietAfterContentMs;
      } else if (!lastThoughtSnapshot && firstResponseDeadline !== null) {
        const remainingFirstMs = Math.max(1, firstResponseDeadline - Date.now());
        timeoutMs =
          remainingStreamMs !== null
            ? Math.min(remainingStreamMs, remainingFirstMs)
            : remainingFirstMs;
      } else if (
        thoughtIdleTimeoutMs !== null &&
        thoughtIdleTimeoutMs !== undefined &&
        Number.isFinite(thoughtIdleTimeoutMs) &&
        thoughtIdleTimeoutMs > 0
      ) {
        const remainingThoughtIdleMs = Math.max(1, lastProgressAt + thoughtIdleTimeoutMs - Date.now());
        timeoutMs =
          remainingStreamMs !== null
            ? Math.min(remainingStreamMs, remainingThoughtIdleMs)
            : remainingThoughtIdleMs;
      } else {
        timeoutMs = remainingStreamMs;
      }

      let frame;
      try {
        frame = await frames.get(timeoutMs, signal);
      } catch (err) {
        if (err?.code === "QUEUE_TIMEOUT") {
          if (lastSnapshot) {
            break;
          }
          const waitedSec =
            !lastThoughtSnapshot && firstResponseDeadline !== null
              ? Math.round((firstResponseTimeoutMs || 0) / 1000)
              : Math.max(1, Math.round((Date.now() - lastProgressAt) / 1000));
          const timeoutErr = new Error(
            `Gemini stream was idle for ${waitedSec} seconds`
          );
          timeoutErr.status = 504;
          throw timeoutErr;
        }
        throw err;
      }

      if (frame instanceof Error) {
        throw frame;
      }

      const raw = frame?.raw ?? "";
      if (raw === "noop" || raw === "") {
        continue;
      }
      if (raw === "close" || raw === "stop") {
        sawServerStop = true;
        break;
      }

      const rawErrCode = extractGeminiErrorCode(raw);
      if (rawErrCode !== null) {
        throw createGeminiErrorFromCode(rawErrCode, model);
      }

      let payload;
      try {
        payload = Buffer.from(raw, "base64");
      } catch {
        continue;
      }

      checkChannelErrorPayload(payload);

      for (const [key, path] of [
        ["cid", FRAME_CID_PATH],
        ["rid", FRAME_RID_PATH],
        ["rcid", FRAME_RCID_PATH],
        ["answered_model_id", FRAME_ANSWERED_MODEL_ID_PATH],
        ["answered_model_name", FRAME_ANSWERED_MODEL_NAME_PATH],
      ]) {
        if (key in ids) continue;
        const val = pbWalkText(payload, path);
        if (val) ids[key] = val;
      }

      const thoughtSnapshot = pbWalkText(payload, FRAME_THOUGHT_PATH);
      if (thoughtSnapshot && thoughtSnapshot !== lastThoughtSnapshot) {
        lastThoughtSnapshot = thoughtSnapshot;
        lastProgressAt = Date.now();
        yield {
          type: "thought",
          snapshot: thoughtSnapshot,
          ...(ids.answered_model_name ? { answeredModelName: ids.answered_model_name } : {}),
          ...(ids.cid ? { cid: ids.cid } : {}),
        };
      }

      const snapshot = pbWalkText(payload, FRAME_TEXT_PATH);
      if (snapshot && snapshot !== lastSnapshot) {
        lastSnapshot = snapshot;
        lastProgressAt = Date.now();
        yield {
          type: "snapshot",
          snapshot,
          ...(ids.answered_model_name ? { answeredModelName: ids.answered_model_name } : {}),
          ...(ids.cid ? { cid: ids.cid } : {}),
        };
      }

      if (pbIntAt(payload, FRAME_COMPLETE_PATH) === 1) {
        sawCompletePayload = true;
        if (turnSettleMs > 0) {
          await sleep(turnSettleMs, signal).catch(() => {});
        }
        break;
      }
    }

    if (Object.keys(ids).length > 0) {
      yield { type: "ids", ids };
    }
  } finally {
    if (signal) signal.removeEventListener("abort", onParentAbort);
    pollAbortController.abort();
    await closeIsolatedResponse(pollResponse).catch(() => {});
    pollResponse = null;
    let pollWaitTimer = null;
    try {
      await Promise.race([
        pollTask.catch(() => {}),
        new Promise((resolve) => {
          pollWaitTimer = setTimeout(resolve, 2000);
        }),
      ]);
    } finally {
      if (pollWaitTimer !== null) clearTimeout(pollWaitTimer);
    }
  }
}

/**
 * High-level turn runner with:
 * - Snapshot -> Delta diffing & `<ctrl94>thought...<ctrl95>` reasoning separation
 * - `ChannelAuthError` metadata refresh & retry (up to `maxAuthRetries = 1`)
 * - Soft-error apology buffering & retry (up to `softRetries = 1`) without leaking
 *   partial text or conversation IDs from discarded attempts.
 */
export async function* runGeminiWebChatTurn({
  state,
  refreshMetadataFn = null,
  prompt,
  model,
  conversation = null,
  temporary = false,
  language = "en",
  uploads = null,
  thinkingLevelId = null,
  expandedThinking = false,
  authUser = null,
  proxyOptions = null,
  signal = undefined,
  softRetries = 1,
  maxAuthRetries = 1,
  firstResponseTimeoutMs = DEFAULT_FIRST_RESPONSE_TIMEOUT_MS,
  thoughtIdleTimeoutMs = DEFAULT_THOUGHT_IDLE_TIMEOUT_MS,
  streamTimeoutMs = DEFAULT_STREAM_TIMEOUT_MS,
  quietAfterContentMs = DEFAULT_QUIET_AFTER_CONTENT_MS,
  turnSettleMs = DEFAULT_TURN_SETTLE_MS,
  handshakeDelayMs = DEFAULT_HANDSHAKE_DELAY_MS,
  pollConnectTimeoutMs = DEFAULT_POLL_CONNECT_TIMEOUT_MS,
  maxPollReconnects = DEFAULT_MAX_POLL_RECONNECTS,
  rpcStepTimeoutMs = DEFAULT_RPC_STEP_TIMEOUT_MS,
} = {}) {
  let activeTemporary = Boolean(temporary);
  let usedTemporaryFallback = false;

  for (let softAttempt = 0; softAttempt <= softRetries; softAttempt += 1) {
    let lastReasoning = "";
    let lastContent = "";
    let pendingContent = "";
    let heldIds = null;
    let committed = false;
    let softErrorText = null;
    let lastSafetyNotice = "";

    const initialMode =
      state?.modeOverrides instanceof Map && state.modeOverrides.has(model)
        ? state.modeOverrides.get(model)
        : resolveProcessSessionMode(model, state?.accountModels);
    const modeCandidates = [initialMode];
    for (const fb of PROCESS_SESSION_MODE_FALLBACKS) {
      if (!modeCandidates.includes(fb)) {
        modeCandidates.push(fb);
      }
    }

    let modeIdx = 0;

    for (let authAttempt = 0; authAttempt <= maxAuthRetries; authAttempt += 1) {
      let authRetried = false;
      while (modeIdx < modeCandidates.length) {
        const activeMode = modeCandidates[modeIdx];
        const effectiveFirstResponseTimeoutMs =
          activeTemporary &&
          !usedTemporaryFallback &&
          Number.isFinite(firstResponseTimeoutMs) &&
          firstResponseTimeoutMs > 0
            ? Math.min(firstResponseTimeoutMs, 15000)
            : firstResponseTimeoutMs;
        try {
          const turnStream = runProcessSessionTurn({
            state,
            prompt,
            model,
            modeOverride: activeMode,
            conversation,
            temporary: activeTemporary,
            language,
            uploads,
            thinkingLevelId,
            expandedThinking,
            authUser,
            proxyOptions,
            signal,
            firstResponseTimeoutMs: effectiveFirstResponseTimeoutMs,
            thoughtIdleTimeoutMs,
            streamTimeoutMs,
            quietAfterContentMs,
            turnSettleMs,
            handshakeDelayMs,
            pollConnectTimeoutMs,
            maxPollReconnects,
            rpcStepTimeoutMs,
          });

          for await (const event of turnStream) {
            if (event.type === "ids") {
              heldIds = event.ids;
              continue;
            }
            if (event.type === "thought") {
              const cleanedThought = cleanGeminiText(event.snapshot);
              if (cleanedThought && cleanedThought !== lastReasoning) {
                const reasoningDelta = computeGeminiStreamDelta(lastReasoning, cleanedThought);
                lastReasoning = cleanedThought;
                if (reasoningDelta) {
                  yield {
                    type: "reasoning",
                    delta: reasoningDelta,
                    ...(event.answeredModelName
                      ? { answeredModelName: event.answeredModelName }
                      : {}),
                    ...(event.cid ? { cid: event.cid } : {}),
                  };
                }
              }
              continue;
            }
            if (event.type !== "snapshot") continue;

            const { reasoning, content } = splitGeminiThoughtAndAnswer(event.snapshot);

            if (reasoning && reasoning !== lastReasoning) {
              const reasoningDelta = computeGeminiStreamDelta(lastReasoning, reasoning);
              lastReasoning = reasoning;
              if (reasoningDelta) {
                yield {
                  type: "reasoning",
                  delta: reasoningDelta,
                  ...(event.answeredModelName
                    ? { answeredModelName: event.answeredModelName }
                    : {}),
                  ...(event.cid ? { cid: event.cid } : {}),
                };
              }
            }

            if (content && content !== lastContent) {
              const safetyCheck = extractGeminiSafetyBlockNotice(content);
              if (safetyCheck.matched && safetyCheck.notice !== lastSafetyNotice) {
                lastSafetyNotice = safetyCheck.notice;
                yield {
                  type: "safety_blocked",
                  notice: safetyCheck.notice,
                  ...(event.answeredModelName
                    ? { answeredModelName: event.answeredModelName }
                    : {}),
                  ...(event.cid ? { cid: event.cid } : {}),
                };
              }

              const lastHadSafety = extractGeminiSafetyBlockNotice(lastContent).matched;
              let contentDelta;
              if (safetyCheck.matched && !lastHadSafety && !content.startsWith(lastContent)) {
                // Google replaced earlier snapshot text with a safety filter notice
                // (possibly shorter or longer than `lastContent`), so emit the clean notice.
                const sep = lastContent
                  ? lastContent.endsWith("\n")
                    ? "\n"
                    : "\n\n"
                  : "";
                contentDelta = `${sep}${safetyCheck.notice}`;
              } else {
                contentDelta = computeGeminiStreamDelta(lastContent, content);
                if (contentDelta && lastContent && !lastContent.endsWith("\n\n")) {
                  const deltaSafety = extractGeminiSafetyBlockNotice(contentDelta);
                  if (deltaSafety.matched && deltaSafety.index === 0) {
                    const sep = lastContent.endsWith("\n") ? "\n" : "\n\n";
                    contentDelta = `${sep}${contentDelta}`;
                  }
                }
              }

              lastContent = content;
              if (!contentDelta) continue;

              if (committed) {
                yield {
                  type: "text",
                  delta: contentDelta,
                  ...(event.answeredModelName
                    ? { answeredModelName: event.answeredModelName }
                    : {}),
                  ...(event.cid ? { cid: event.cid } : {}),
                };
                continue;
              }

              pendingContent += contentDelta;
              if (isSoftError(pendingContent)) {
                softErrorText = pendingContent.trim();
                break;
              }
              if (!couldBeSoftError(pendingContent)) {
                committed = true;
                yield {
                  type: "text",
                  delta: pendingContent,
                  ...(event.answeredModelName
                    ? { answeredModelName: event.answeredModelName }
                    : {}),
                  ...(event.cid ? { cid: event.cid } : {}),
                };
                pendingContent = "";
              }
            }
          }

          if (modeIdx > 0 && state?.modeOverrides instanceof Map) {
            state.modeOverrides.set(model, activeMode);
          }
          break;
        } catch (error) {
          if (
            activeTemporary &&
            !usedTemporaryFallback &&
            !committed &&
            !lastReasoning &&
            !signal?.aborted &&
            (error instanceof ModelModeRefusedError ||
              error?.geminiErrorCode === 1050 ||
              error?.geminiErrorCode === 1052 ||
              error?.status === 504 ||
              /\b105[02]\b/.test(String(error?.message || "")))
          ) {
            activeTemporary = false;
            usedTemporaryFallback = true;
            modeIdx = 0;
            heldIds = null;
            lastContent = "";
            pendingContent = "";
            softErrorText = null;
            continue;
          }
          if (error instanceof ModelModeRefusedError) {
            if (modeIdx + 1 < modeCandidates.length) {
              modeIdx += 1;
              continue;
            }
            throw error;
          }
          if (
            error instanceof ChannelAuthError &&
            authAttempt < maxAuthRetries &&
            typeof refreshMetadataFn === "function"
          ) {
            await refreshMetadataFn();
            authRetried = true;
            break;
          }
          throw error;
        }
      }
      if (!authRetried) break;
    }

    if (softErrorText !== null) {
      if (
        activeTemporary &&
        !usedTemporaryFallback &&
        !committed &&
        !lastReasoning &&
        !signal?.aborted
      ) {
        activeTemporary = false;
        usedTemporaryFallback = true;
        softAttempt -= 1;
        continue;
      }
      if (softAttempt < softRetries) {
        continue;
      }
      const err = new Error(`Gemini returned an error message: ${softErrorText}`);
      err.status = 502;
      throw err;
    }

    if (!committed && pendingContent) {
      committed = true;
      yield { type: "text", delta: pendingContent };
      pendingContent = "";
    }

    if (!committed && !lastReasoning) {
      if (activeTemporary && !usedTemporaryFallback && !signal?.aborted) {
        activeTemporary = false;
        usedTemporaryFallback = true;
        softAttempt -= 1;
        continue;
      }
      if (softAttempt < softRetries && !signal?.aborted) {
        continue;
      }
      const err = new Error("Gemini stream ended without a response");
      err.status = 502;
      throw err;
    }

    if (heldIds) {
      yield {
        type: "ids",
        ids: heldIds,
        ...(usedTemporaryFallback ? { shouldCleanupCid: true } : {}),
      };
    }
    return;
  }
}
