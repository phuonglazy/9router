// Gemini Web protocol parser, model registry, thinking levels, SAPISIDHASH,
// soft-error detector, content cleaner, and error codes.
// Ported from gpt4free `g4f/Provider/needs_auth/Gemini.py` and `gemini_utils.py`.

import crypto from "node:crypto";
import { GEMINI_CLIENT_ID, pbFields, pbIntAt, pbWalk } from "./protobuf.js";

export const GEMINI_BASE_URL = "https://gemini.google.com";
export const GEMINI_APP_URL = "https://gemini.google.com/app";
export const PROCESS_SESSION_URL = "https://geminiweb-pa.clients6.google.com/v1/processSession";
export const PROCESS_SESSION_HOST = "geminiweb-pa.clients6.google.com";
export const ROTATE_COOKIES_URL = "https://accounts.google.com/RotateCookies";
export const UPLOAD_IMAGE_URL = "https://content-push.googleapis.com/upload/";
export const REQUEST_BL_PARAM = "boq_assistant-bard-web-server_20260525.09_p0";
export const DEFAULT_UPLOAD_PUSH_ID = "feeds/mcudyrk2a4khkz";
export const SEND_REFUSED_SUFFIX = "3,7]";

export const ACCOUNT_STATUS_AVAILABLE = 1000;
export const ACCOUNT_STATUS_AUTO_ONLY = 1016;
export const ACCOUNT_STATUS_UNAUTHENTICATED = ACCOUNT_STATUS_AUTO_ONLY;

export const MODEL_HEADER_KEY = "x-goog-ext-525001261-jspb";
export const MODEL_HEADER_AUXILIARY = {
  "x-goog-ext-73010989-jspb": "[0]",
  "x-goog-ext-73010990-jspb": "[0]",
};

export const REQUEST_HEADERS = {
  accept: "*/*",
  origin: "https://gemini.google.com",
  referer: "https://gemini.google.com/",
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  "x-same-domain": "1",
};

export const APP_PAGE_HEADERS = {
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9",
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  "sec-ch-ua": '"Chromium";v="142", "Google Chrome";v="142"',
  "sec-ch-ua-platform": '"Windows"',
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  "upgrade-insecure-requests": "1",
};

export const PROCESS_SESSION_HEADERS = {
  accept: "*/*",
  "content-type": "application/x-www-form-urlencoded",
  origin: "https://gemini.google.com",
  referer: "https://gemini.google.com/",
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  "x-goog-authuser": "0",
  "sec-ch-ua": '"Chromium";v="142", "Google Chrome";v="142"',
  "sec-ch-ua-platform": '"Windows"',
  "sec-fetch-dest": "empty",
  "sec-fetch-mode": "cors",
  "sec-fetch-site": "same-site",
};

export const UPLOAD_IMAGE_HEADERS = {
  accept: "*/*",
  "accept-language": "en-US,en;q=0.7",
  authorization: "Basic c2F2ZXM6cyNMdGhlNmxzd2F2b0RsN3J1d1U=",
  "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
  origin: "https://gemini.google.com",
  "push-id": DEFAULT_UPLOAD_PUSH_ID,
  referer: "https://gemini.google.com/",
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  "x-goog-upload-command": "start",
  "x-goog-upload-header-content-length": "",
  "x-goog-upload-protocol": "resumable",
  "x-tenant-id": "bard-storage",
};

export const SOFT_ERROR_PREFIXES = [
  "sorry, something went wrong",
  "i seem to be encountering an error",
  "i encountered an error doing what you asked",
  "i'm having a hard time fulfilling your request",
  "something went wrong",
];

export const ACCOUNT_MODEL_MODES = {
  hydrogen: 1,
  neon: 3,
  carbon: 8,
};

export const ACCOUNT_MODEL_LABELS = {
  hydrogen: "4 Hydrogen",
  neon: "4 Neon",
  carbon: "4 Carbon",
};

export const PUBLIC_MODEL_PREFIX = "gemini-4-";
export const THINKING_SUFFIX_LEVELS = ["low", "medium", "high"];

export const MODEL_FAMILIES = {
  "gemini-3.6-flash": "flash",
  "gemini-3.5-flash-lite": "flash",
  "gemini-3.1-pro": "pro",
  "gemini-3.7-flash": "flash",
  "gemini-3.8-flash": "flash",
  "gemini-3.8-pro": "pro",
};

export const ANONYMOUS_MODELS = new Set([
  "gemini-3.6-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.7-flash",
  "gemini-3.8-flash",
]);

export const KNOWN_MODEL_IDS = {
  fbb127bbb056c959: "flash",
  "5bf011840784117a": "thinking",
  "9d8ca3786ebdfbea": "pro",
  "56fdd199312815e2": "flash", // 4 Hydrogen
  e6fa609c3fa255c0: "pro", // 4 Neon
  "95a4c0abcba24364": "pro", // 4 Carbon
};

export const UNSUPPORTED_PROCESS_SESSION_MODES = new Set([4, 7, 10, 11, 13]);
export const PROCESS_SESSION_MODE_FALLBACKS = [null, 6, 9];

export const STATIC_MODELS = {
  "gemini-3.5-flash-lite": { mode: 6, label: "Gemini 3.5 Flash-Lite" },
  "gemini-3.1-pro": { mode: 3, label: "Gemini 3.1 Pro" },
  "gemini-3.7-flash": { mode: 9, label: "Gemini 3.7 Flash" },
  "gemini-3.8-flash": { mode: 9, label: "Gemini 3.8 Flash" },
  "gemini-3.8-pro": { mode: 3, label: "Gemini 3.8 Pro" },
};

for (const [family, mode] of Object.entries(ACCOUNT_MODEL_MODES)) {
  const baseId = `${PUBLIC_MODEL_PREFIX}${family}`;
  const baseLabel = `Gemini ${ACCOUNT_MODEL_LABELS[family]}`;
  STATIC_MODELS[baseId] = { mode, label: baseLabel };
  for (const level of THINKING_SUFFIX_LEVELS) {
    const levelLabel = level.charAt(0).toUpperCase() + level.slice(1);
    STATIC_MODELS[`${baseId}-${level}`] = {
      mode,
      label: `${baseLabel} (${levelLabel})`,
    };
  }
}

export const MODEL_ALIASES = {
  "gemini-2.0": "gemini-3.8-flash",
  "gemini-2.0-flash": "gemini-3.8-flash",
  "gemini-2.0-flash-thinking": "gemini-3.8-flash",
  "gemini-2.0-flash-thinking-with-apps": "gemini-3.8-flash",
  "gemini-2.5-flash": "gemini-3.8-flash",
  "gemini-2.5-pro": "gemini-3.1-pro",
  "gemini-3.1-flash-lite": "gemini-3.5-flash-lite",
  "gemini-3.5-flash": "gemini-3.8-flash",
  "gemini-3.5-flash-thinking": "gemini-3.8-flash",
  "gemini-3.6-flash": "gemini-3.8-flash",
  "gemini-3.6-flash-thinking": "gemini-3.8-flash",
  "gemini-3.5-flash-thinking-lite": "gemini-3.5-flash-lite",
  "gemini-3.5-flash-lite-thinking": "gemini-3.5-flash-lite",
  "gemini-flash-lite": "gemini-3.5-flash-lite",
  ...Object.fromEntries(Object.keys(STATIC_MODELS).map((k) => [k, k])),
};

export const EXPANDED_MODEL_ALIASES = new Set([
  "gemini-2.0-flash-thinking",
  "gemini-2.0-flash-thinking-with-apps",
  "gemini-3.5-flash-thinking",
  "gemini-3.6-flash-thinking",
  "gemini-3.5-flash-thinking-lite",
  "gemini-3.5-flash-lite-thinking",
]);

export const THINKING_LEVEL_ALIASES = {
  low: "Low",
  light: "Low",
  fast: "Low",
  minimal: "Low",
  none: "Low",
  medium: "Medium",
  balanced: "Medium",
  high: "High",
  deep: "High",
  max: "High",
  "x-high": "High",
  xhigh: "High",
};

export const DEFAULT_THINKING_LEVEL_IDS = {
  Low: 1,
  Medium: 4,
  High: 2,
};
export const DEFAULT_THINKING_LEVEL = "Low";

export const THINKING_LEVELS = [
  { id: DEFAULT_THINKING_LEVEL_IDS.Low, label: "Low", description: "Fast and efficient" },
  { id: DEFAULT_THINKING_LEVEL_IDS.Medium, label: "Medium", description: "Balanced depth" },
  { id: DEFAULT_THINKING_LEVEL_IDS.High, label: "High", description: "Extra thorough" },
];

export const GEMINI_ERROR_MESSAGES = {
  1013: "Gemini encountered a temporary generation error",
  1037: "Gemini usage limit exceeded for the requested model",
  1040: "Gemini requires accepting the updated Terms of Service on gemini.google.com",
  1050: "The requested Gemini model is inconsistent with the conversation",
  1052: "The requested Gemini model header is invalid or unavailable",
  1060: "Gemini temporarily blocked this IP address",
  1095: "Gemini burst limit on this account; it clears in about 1-2 minutes",
};

const BUILD_LABEL_PATTERN = /(?:boq_gemini-web-uiserver|boq_assistant-bard-web-server)_[A-Za-z0-9_.-]+/;
const CFB2H_PATTERN = /"cfb2h"\s*:\s*"(.*?)"/;
const ACCOUNT_EMAIL_PATTERN = /"oPEP7c"\s*:\s*"([^"]+@[^"]+)"/;
const XSRF_PATTERN = /SNlM0e(?:\\?"|"):\\?"(.*?)(?:\\?"|")/;
const SID_PATTERN = /FdrFJe(?:\\?"|"):\\?"([\d-]+)(?:\\?"|")/;
const PUSH_ID_PATTERN = /qKIAYe(?:\\?"|"):\\?"(.*?)(?:\\?"|")/;
const SERVER_TOKEN_PATTERN = /"PI9WOb"\s*:\s*"([^"]+)"/;
const API_KEY_PATTERN = /"d2zJAe"\s*:\s*"([^"]+)"/;
const LZ8RBB_LOGGED_IN_PATTERN = /"Lz8rbb"\s*:\s*true/;
const BARD_ERROR_PATTERN = /BardErrorInfo\s*\[(\d+)\]/;
const BARD_ERROR_LOOSE_PATTERN = /BardErrorInfo[^\d]{0,32}(\d{4})/;
const INTERNAL_CODE_PATTERN = /```(?:python|javascript|text)\?code_(?:reference|stdout)&code_event_index=\d+\n[\s\S]*?```\n?/g;

export class ChannelAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "ChannelAuthError";
    this.status = 401;
  }
}

export const GEMINI_SAFETY_BLOCK_RE =
  /(?:This request was blocked by Gemini['’]s filters|Response was blocked(?:\s+(?:by|due to))?|blocked by Gemini['’]s filters|Yêu cầu này đã bị bộ lọc(?:\s+an toàn)? của Gemini chặn|Phản hồi(?:\s+này)? đã bị bộ lọc(?:\s+an toàn)? của Gemini chặn)/i;

/**
 * Detect whether Gemini replaced or truncated a response mid-stream with its
 * safety filter message, returning `{ matched, index, notice }`.
 */
export function extractGeminiSafetyBlockNotice(text) {
  const str = typeof text === "string" ? text : "";
  if (!str) return { matched: false, index: -1, notice: "" };
  const match = GEMINI_SAFETY_BLOCK_RE.exec(str);
  if (!match) return { matched: false, index: -1, notice: "" };
  const notice = str.slice(match.index).trim();
  return {
    matched: true,
    index: match.index,
    notice,
  };
}

export function isSoftError(content) {
  if (!content || typeof content !== "string") return false;
  const text = content.trim().toLowerCase();
  if (!text) return false;
  return SOFT_ERROR_PREFIXES.some((prefix) => text.startsWith(prefix));
}

export function couldBeSoftError(content) {
  if (!content || typeof content !== "string") return true;
  const text = content.trim().toLowerCase();
  if (!text) return true;
  return SOFT_ERROR_PREFIXES.some((prefix) => prefix.startsWith(text));
}

export function makeSapisidHash(cookies, timestamp = Math.floor(Date.now() / 1000)) {
  if (!cookies) return null;
  const getCookie = (name) =>
    cookies instanceof Map ? cookies.get(name) : cookies[name];
  const sapisid =
    getCookie("SAPISID") ||
    getCookie("__Secure-1PAPISID") ||
    getCookie("__Secure-3PAPISID");
  if (!sapisid) return null;
  const digest = crypto
    .createHash("sha1")
    .update(`${timestamp} ${sapisid} https://gemini.google.com`)
    .digest("hex");
  return `SAPISIDHASH ${timestamp}_${digest}`;
}

export function parseGeminiAppPage(html) {
  const text = String(html || "");
  const snlm0e = XSRF_PATTERN.exec(text)?.[1] || null;
  const email = ACCOUNT_EMAIL_PATTERN.exec(text)?.[1] || null;
  const sid = SID_PATTERN.exec(text)?.[1] || null;
  const serverToken = SERVER_TOKEN_PATTERN.exec(text)?.[1] || null;
  const apiKey = API_KEY_PATTERN.exec(text)?.[1] || null;
  const pushId = PUSH_ID_PATTERN.exec(text)?.[1] || DEFAULT_UPLOAD_PUSH_ID;
  const buildMatch = BUILD_LABEL_PATTERN.exec(text)?.[0] || CFB2H_PATTERN.exec(text)?.[1] || null;
  const bl = buildMatch || REQUEST_BL_PARAM;
  const lz8rbb = LZ8RBB_LOGGED_IN_PATTERN.test(text);
  const isAuthenticated = Boolean(lz8rbb || email || snlm0e);
  const signedIn = Boolean(lz8rbb || email || serverToken || sid || snlm0e);

  return {
    signedIn,
    isAuthenticated,
    email,
    snlm0e,
    sid,
    serverToken,
    apiKey,
    pushId,
    bl,
  };
}

export function getNestedValue(value, path, defaultValue = null) {
  let current = value;
  for (const key of path) {
    if (typeof key === "number") {
      if (!Array.isArray(current)) return defaultValue;
      const idx = key < 0 ? current.length + key : key;
      if (idx < 0 || idx >= current.length) return defaultValue;
      current = current[idx];
    } else if (current && typeof current === "object" && !Array.isArray(current) && key in current) {
      current = current[key];
    } else {
      return defaultValue;
    }
  }
  return current === undefined || current === null ? defaultValue : current;
}

export function* iterWrbPayloads(value) {
  if (Array.isArray(value)) {
    if (value.length >= 3 && value[0] === "wrb.fr" && typeof value[2] === "string") {
      yield value[2];
      return;
    }
    for (const item of value) {
      yield* iterWrbPayloads(item);
    }
  }
}

/**
 * Parse Google's length-prefixed frames (UTF-16 code unit lengths).
 * JavaScript strings are indexed by UTF-16 code units natively.
 * Returns an object `{ frames, remaining }` that is also iterable as `[frames, remaining]`.
 */
export function parseGoogleFrames(content) {
  const str = String(content || "");
  const frames = [];
  let position = 0;

  while (position < str.length) {
    while (position < str.length && /\s/.test(str[position])) {
      position += 1;
    }
    if (position >= str.length) break;

    const rest = str.slice(position);
    const match = /^(\d+)\n/.exec(rest);
    if (!match) break;

    const length = Number.parseInt(match[1], 10);
    const start = position + match[1].length;
    const end = start + length;
    if (end > str.length) break;

    const chunk = str.slice(start, end).trim();
    position = end;
    if (!chunk) continue;

    try {
      const parsed = JSON.parse(chunk);
      if (Array.isArray(parsed)) {
        frames.push(...parsed);
      } else {
        frames.push(parsed);
      }
    } catch {
      continue;
    }
  }

  const remaining = str.slice(position);
  const result = {
    frames,
    remaining,
    *[Symbol.iterator]() {
      yield frames;
      yield remaining;
    },
  };
  return result;
}

export function* iterGoogleJson(content) {
  let trimmed = String(content || "").trimStart();
  if (trimmed.startsWith(")]}'")) {
    trimmed = trimmed.slice(4).trimStart();
  }
  const { frames } = parseGoogleFrames(trimmed);
  if (frames.length > 0) {
    yield* frames;
    return;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed !== null && parsed !== undefined) {
      if (Array.isArray(parsed)) yield* parsed;
      else yield parsed;
      return;
    }
  } catch {
    // Fallback to line-by-line
  }
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^\d+$/.test(line)) continue;
    try {
      const parsed = JSON.parse(line);
      if (Array.isArray(parsed)) yield* parsed;
      else yield parsed;
    } catch {
      continue;
    }
  }
}

export function computeModelCapacity(tierFlags = [], capabilityFlags = []) {
  const tiers = Array.isArray(tierFlags) ? tierFlags : [];
  const caps = Array.isArray(capabilityFlags) ? capabilityFlags : [];
  if (tiers.includes(21)) return [1, 13];
  if (tiers.includes(22)) return [2, 13];
  if (caps.includes(115)) return [4, 12];
  if (tiers.includes(16) || caps.includes(106)) return [3, 12];
  if (tiers.includes(8) || (!caps.includes(106) && caps.includes(19))) return [2, 12];
  return [1, 12];
}

export function inferModelFamily(modelId, displayName = "", description = "", mode = null) {
  if (modelId in KNOWN_MODEL_IDS) return KNOWN_MODEL_IDS[modelId];
  const label = `${displayName} ${description}`.toLowerCase();
  if (label.includes("thinking")) return "thinking";
  if (label.includes("pro") || label.includes("neon") || label.includes("carbon")) return "pro";
  if (label.includes("flash") || label.includes("hydrogen")) return "flash";
  if (mode === 3 || mode === 8) return "pro";
  if (mode === 9 || mode === 1) return "flash";
  return null;
}

export function buildModelHeaders(modelId, capacity = 1, capacityField = 12) {
  const header = [1, null, null, null, modelId, null, null, 0, [4], null, null];
  if (capacityField === 13) {
    header.push(null, capacity);
  } else {
    header.push(capacity);
  }
  return {
    [MODEL_HEADER_KEY]: JSON.stringify(header),
    ...MODEL_HEADER_AUXILIARY,
  };
}

export function parseAccountThinkingLevels(content) {
  const levelsByMode = {};
  for (const frame of iterGoogleJson(content)) {
    for (const payload of iterWrbPayloads(frame)) {
      let body;
      try {
        body = JSON.parse(payload);
      } catch {
        continue;
      }
      const groups = getNestedValue(body, [24, 1], []);
      if (!Array.isArray(groups)) continue;
      for (const group of groups) {
        if (!Array.isArray(group) || group.length < 2) continue;
        const [info, rawLevels] = group;
        if (!Array.isArray(info) || !Array.isArray(rawLevels)) continue;
        const mode = getNestedValue(info, [1]);
        if (!Number.isInteger(mode)) continue;
        const menuTitle = getNestedValue(info, [16]);
        const levels = [];
        for (const rawLevel of rawLevels) {
          if (!Array.isArray(rawLevel)) continue;
          const levelId = getNestedValue(rawLevel, [0]);
          const label = getNestedValue(rawLevel, [1]);
          if (!Number.isInteger(levelId) || typeof label !== "string") continue;
          const description = getNestedValue(rawLevel, [2]);
          levels.push({
            id: levelId,
            label,
            description: typeof description === "string" ? description : null,
          });
        }
        if (levels.length > 0) {
          levelsByMode[mode] = {
            menu_title: typeof menuTitle === "string" ? menuTitle : null,
            levels,
          };
        }
      }
    }
  }
  return levelsByMode;
}

export function parseAccountModels(content) {
  let statusCode = null;
  const registry = {};
  const thinkingLevels = parseAccountThinkingLevels(content);

  for (const frame of iterGoogleJson(content)) {
    for (const payload of iterWrbPayloads(frame)) {
      let body;
      try {
        body = JSON.parse(payload);
      } catch {
        continue;
      }
      const currentStatus = getNestedValue(body, [14]);
      if (Number.isInteger(currentStatus)) {
        statusCode = currentStatus;
      }
      const modelsList = getNestedValue(body, [15], []);
      if (!Array.isArray(modelsList)) continue;
      const tierFlags = getNestedValue(body, [16], []);
      const capabilityFlags = getNestedValue(body, [17], []);
      const [capacity, capacityField] = computeModelCapacity(tierFlags, capabilityFlags);

      for (const modelData of modelsList) {
        if (!Array.isArray(modelData)) continue;
        const label = getNestedValue(modelData, [-1], "");
        const modelId = getNestedValue(modelData, [0], "");
        const displayName = getNestedValue(modelData, [1], "");
        const description = getNestedValue(modelData, [2], "");
        const mode = getNestedValue(modelData, [17], "");
        if (typeof modelId !== "string" || !modelId) continue;

        const isAuto = String(label || displayName || "").trim().toLowerCase() === "auto";
        const family = isAuto
          ? null
          : inferModelFamily(modelId, `${label} ${displayName}`, description, mode);
        const available =
          statusCode === null ||
          statusCode === ACCOUNT_STATUS_AVAILABLE ||
          statusCode === ACCOUNT_STATUS_AUTO_ONLY;
        const menu = Number.isInteger(mode) ? thinkingLevels[mode] : null;

        registry[modelId] = {
          id: modelId,
          label,
          mode,
          family,
          display_name: displayName,
          description,
          capacity,
          capacity_field: capacityField,
          available,
          is_auto: isAuto,
          thinking_menu_title: menu?.menu_title || null,
          thinking_levels: menu?.levels || [],
          headers: buildModelHeaders(modelId, capacity, capacityField),
        };
      }
    }
  }

  if (Object.keys(registry).length > 0 && statusCode === null) {
    statusCode = ACCOUNT_STATUS_AVAILABLE;
  }

  return {
    status: statusCode,
    models: registry,
    *[Symbol.iterator]() {
      yield statusCode;
      yield registry;
    },
  };
}

export function splitPublicModel(model) {
  const name = String(model || "")
    .replace(/\([^()]+\)\s*$/, "")
    .trim()
    .toLowerCase();
  if (!name.startsWith(PUBLIC_MODEL_PREFIX)) return [null, null];
  const rest = name.slice(PUBLIC_MODEL_PREFIX.length);
  for (const level of THINKING_SUFFIX_LEVELS) {
    const suffix = `-${level}`;
    if (rest.endsWith(suffix)) {
      const family = rest.slice(0, -suffix.length);
      return family in ACCOUNT_MODEL_MODES ? [family, level] : [null, null];
    }
  }
  if (rest in ACCOUNT_MODEL_MODES) {
    return [rest, null];
  }
  return [null, null];
}

export function publicModelName(family) {
  return `${PUBLIC_MODEL_PREFIX}${family}`;
}

export function accountModelFamily(data) {
  if (!data || typeof data !== "object") return null;
  const labels = new Set([
    String(data.label || "").trim().toLowerCase(),
    String(data.display_name || "").trim().toLowerCase(),
  ]);
  for (const [family, label] of Object.entries(ACCOUNT_MODEL_LABELS)) {
    if (labels.has(label.toLowerCase())) return family;
  }
  const mode = data.mode;
  for (const [family, knownMode] of Object.entries(ACCOUNT_MODEL_MODES)) {
    if (mode === knownMode) return family;
  }
  return null;
}

export function findAccountModelId(family, accountModels = {}) {
  for (const [modelId, data] of Object.entries(accountModels || {})) {
    if (data?.is_auto) continue;
    if (accountModelFamily(data) === family) return modelId;
  }
  const mode = ACCOUNT_MODEL_MODES[family];
  if (mode === undefined) return null;
  for (const [modelId, data] of Object.entries(accountModels || {})) {
    if (data?.is_auto) continue;
    if (data?.mode === mode) return modelId;
  }
  return null;
}

export function resolveAccountModel(model, accountModels = {}) {
  if (!model) return model;
  const [family] = splitPublicModel(model);
  if (family !== null) {
    return findAccountModelId(family, accountModels) || model;
  }
  if (!accountModels || Object.keys(accountModels).length === 0 || model in accountModels) {
    return model;
  }
  const name = String(model).trim().toLowerCase();
  for (const [modelId, data] of Object.entries(accountModels)) {
    if (data?.is_auto) continue;
    const labels = new Set([
      String(data?.label || "").trim().toLowerCase(),
      String(data?.display_name || "").trim().toLowerCase(),
    ]);
    if (labels.has(name)) return modelId;
  }
  for (const [modelId, data] of Object.entries(accountModels)) {
    if (data?.is_auto) continue;
    if (accountModelFamily(data) === name) return modelId;
    for (const label of [data?.label, data?.display_name]) {
      const words = String(label || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (words.length > 1 && words[words.length - 1] === name) {
        return modelId;
      }
    }
  }
  return model;
}

export function resolveLegacyModel(model, thinkOverride = null) {
  let cleanModel = String(model || "gemini-3.8-flash")
    .replace(/\([^()]+\)\s*$/, "")
    .trim();
  const requestedModel = cleanModel;
  let thinkMode = thinkOverride;

  if (cleanModel.includes("@think=")) {
    const idx = cleanModel.lastIndexOf("@think=");
    const thinkValue = cleanModel.slice(idx + 7);
    cleanModel = cleanModel.slice(0, idx);
    const parsed = Number.parseInt(thinkValue, 10);
    if (Number.isNaN(parsed) || String(parsed) !== thinkValue.trim()) {
      throw new Error(`Invalid thinking mode: ${thinkValue}`);
    }
    thinkMode = parsed;
  }

  if (thinkMode !== null && thinkMode !== undefined) {
    if (!Number.isInteger(thinkMode) || thinkMode < 0 || thinkMode > 4) {
      throw new Error("Thinking mode must be an integer between 0 and 4");
    }
  }

  const expandedThinking =
    thinkMode === null || thinkMode === undefined
      ? EXPANDED_MODEL_ALIASES.has(requestedModel) || requestedModel.toLowerCase().includes("thinking")
      : thinkMode <= 2;

  if (cleanModel in MODEL_ALIASES) {
    cleanModel = MODEL_ALIASES[cleanModel];
  } else if (expandedThinking && cleanModel.toLowerCase().includes("thinking")) {
    let stripped = cleanModel.replace(/-thinking(-with-apps)?/gi, "");
    stripped = stripped.replace(/-lite-thinking/gi, "-lite");
    stripped = stripped.replace(/-thinking-lite/gi, "-lite");
    cleanModel = MODEL_ALIASES[stripped] || stripped;
  }

  return { model: cleanModel, expandedThinking };
}

export function getModelMode(model, accountModels = {}) {
  if (accountModels && model in accountModels && Number.isInteger(accountModels[model]?.mode)) {
    return accountModels[model].mode;
  }
  const canonical = MODEL_ALIASES[model] || model;
  if (canonical in STATIC_MODELS) {
    return STATIC_MODELS[canonical].mode;
  }
  const [family] = splitPublicModel(canonical);
  if (family && family in ACCOUNT_MODEL_MODES) {
    return ACCOUNT_MODEL_MODES[family];
  }
  const lower = String(canonical || "").toLowerCase();
  if (lower.includes("pro")) return 3;
  if (lower.includes("lite")) return 6;
  return 9;
}

export function resolveProcessSessionMode(model, accountModels = {}) {
  const mode = getModelMode(model, accountModels);
  if (UNSUPPORTED_PROCESS_SESSION_MODES.has(mode)) {
    return null;
  }
  return mode;
}

export function getModelFamily(model, accountModels = {}) {
  if (accountModels && model in accountModels) {
    return accountModels[model]?.family || "flash";
  }
  const canonical = MODEL_ALIASES[model] || model;
  if (canonical in MODEL_FAMILIES) {
    return MODEL_FAMILIES[canonical];
  }
  const lower = String(canonical || "").toLowerCase();
  if (lower.includes("pro")) return "pro";
  return "flash";
}

export function getModelHeaders(model, accountModels = {}) {
  if (!accountModels || Object.keys(accountModels).length === 0) return {};
  const resolved = resolveAccountModel(model, accountModels);
  for (const candidate of [resolved, model, MODEL_ALIASES[model]]) {
    if (!candidate) continue;
    const data = accountModels[candidate];
    if (data?.headers) return { ...data.headers };
  }
  const [publicFamily] = splitPublicModel(model);
  const family = publicFamily || getModelFamily(model, accountModels);
  const canonical = MODEL_ALIASES[model] || model;
  const targetMode =
    publicFamily && publicFamily in ACCOUNT_MODEL_MODES
      ? ACCOUNT_MODEL_MODES[publicFamily]
      : canonical in STATIC_MODELS
        ? STATIC_MODELS[canonical].mode
        : getModelMode(canonical, accountModels);

  // Prefer exact non-Auto mode match first (e.g. gemini-3.8-pro mode 3 -> 4 Neon mode 3)
  if (Number.isInteger(targetMode)) {
    for (const modelData of Object.values(accountModels)) {
      if (modelData?.is_auto) continue;
      if (modelData?.mode === targetMode && modelData?.headers) {
        return { ...modelData.headers };
      }
    }
  }

  for (const modelData of Object.values(accountModels)) {
    if (modelData?.is_auto) continue;
    if (modelData?.family === family && modelData?.headers) {
      return { ...modelData.headers };
    }
  }
  // Auto-only plan fallback: send the account's default entry rather than empty
  for (const modelData of Object.values(accountModels)) {
    if (modelData?.headers) {
      return { ...modelData.headers };
    }
  }
  return {};
}

const DEFAULT_PUBLIC_FAMILY_MODEL_IDS = {
  hydrogen: "56fdd199312815e2",
  neon: "e6fa609c3fa255c0",
  carbon: "95a4c0abcba24364",
};

/**
 * Resolve the backend model ID (`f1.f1.f2` in `AID=0` setup) so Google executes
 * the requested model (e.g. `4 Neon` `e6fa609c3fa255c0` or `4 Carbon` `95a4c0abcba24364`)
 * instead of silently falling back to `4 Hydrogen` (`56fdd199312815e2`).
 */
export function resolveClientModelId(model, accountModels = {}) {
  const cleanModel = typeof model === "string" ? model.trim() : "";
  if (
    cleanModel &&
    accountModels &&
    cleanModel in accountModels &&
    !accountModels[cleanModel]?.is_auto
  ) {
    return cleanModel;
  }

  const resolved = resolveAccountModel(cleanModel, accountModels);
  if (
    resolved &&
    accountModels &&
    resolved in accountModels &&
    !accountModels[resolved]?.is_auto
  ) {
    return resolved;
  }

  const headers = getModelHeaders(cleanModel, accountModels);
  const rawHeader = headers?.[MODEL_HEADER_KEY];
  if (typeof rawHeader === "string" && rawHeader) {
    try {
      const parsed = JSON.parse(rawHeader);
      if (Array.isArray(parsed) && typeof parsed[4] === "string" && parsed[4].trim()) {
        const headerId = parsed[4].trim();
        if (!accountModels?.[headerId]?.is_auto) {
          return headerId;
        }
      }
    } catch {
      /* ignore malformed header JSON */
    }
  }

  if (cleanModel && cleanModel in KNOWN_MODEL_IDS) {
    return cleanModel;
  }
  const [publicFamily] = splitPublicModel(cleanModel);
  if (publicFamily && publicFamily in DEFAULT_PUBLIC_FAMILY_MODEL_IDS) {
    return DEFAULT_PUBLIC_FAMILY_MODEL_IDS[publicFamily];
  }
  const fallbackMode = cleanModel ? getModelMode(cleanModel, accountModels) : null;
  if (fallbackMode === 3) return DEFAULT_PUBLIC_FAMILY_MODEL_IDS.neon;
  if (fallbackMode === 8) return DEFAULT_PUBLIC_FAMILY_MODEL_IDS.carbon;

  return GEMINI_CLIENT_ID;
}

export function getThinkingLevelsForModel(model, accountModels = {}) {
  const [, suffixLevel] = splitPublicModel(model);
  const resolved = resolveAccountModel(model, accountModels);
  const data = accountModels?.[resolved] || {};
  let levels =
    Array.isArray(data.thinking_levels) && data.thinking_levels.length > 0
      ? data.thinking_levels.map((l) => ({ ...l }))
      : THINKING_LEVELS.map((l) => ({ ...l }));

  if (suffixLevel !== null) {
    levels = levels.filter(
      (l) => String(l.label || "").trim().toLowerCase() === suffixLevel
    );
  }
  return levels;
}

export function resolveThinkingLevelId(model, level, accountModels = {}) {
  const [, suffixLevel] = splitPublicModel(model);
  const trimmedLevel =
    level !== null && level !== undefined ? String(level).trim() : "";
  const isAutoLevel = trimmedLevel.toLowerCase() === "auto";
  const effectiveLevel =
    trimmedLevel !== "" && !isAutoLevel
      ? level
      : suffixLevel
        ? suffixLevel.charAt(0).toUpperCase() + suffixLevel.slice(1)
        : null;

  if (effectiveLevel === null || effectiveLevel === undefined) return null;

  const selectable = getThinkingLevelsForModel(model, accountModels);
  if (typeof effectiveLevel === "number" && Number.isInteger(effectiveLevel)) {
    const known = new Set(selectable.map((item) => item.id));
    if (known.has(effectiveLevel)) return effectiveLevel;
  }

  let name = String(effectiveLevel).trim();
  if (name.toLowerCase() in THINKING_LEVEL_ALIASES) {
    name = THINKING_LEVEL_ALIASES[name.toLowerCase()];
  }
  for (const item of selectable) {
    if (String(item.label || "").trim().toLowerCase() === name.toLowerCase()) {
      return item.id;
    }
  }
  return null;
}

export function validateModelAccess(
  model,
  {
    accountStatus = null,
    accountModels = {},
    allowModelFallback = false,
    publicLabel = null,
  } = {}
) {
  const display = publicLabel || model;
  if (accountModels && model in accountModels) return;
  const canonical = MODEL_ALIASES[model] || model;
  if (allowModelFallback || accountStatus === null || accountStatus === undefined) {
    return;
  }
  const family = getModelFamily(canonical, accountModels);
  if (
    accountStatus === ACCOUNT_STATUS_UNAUTHENTICATED &&
    !ANONYMOUS_MODELS.has(canonical) &&
    family === "pro"
  ) {
    const err = new Error(
      `Gemini model '${display}' needs a plan above Auto and this account is on the free Auto-only tier`
    );
    err.status = 402;
    err.code = "PLAN_REQUIRED";
    throw err;
  }
  if (
    accountStatus !== ACCOUNT_STATUS_AVAILABLE &&
    accountStatus !== ACCOUNT_STATUS_UNAUTHENTICATED
  ) {
    const err = new Error(`Gemini account is unavailable (status ${accountStatus})`);
    err.status = 403;
    throw err;
  }
  if (family !== "pro" || !accountModels || Object.keys(accountModels).length === 0) {
    return;
  }
  if (Object.values(accountModels).every((item) => item?.is_auto)) {
    return;
  }
  const hasPro = Object.values(accountModels).some(
    (item) => item?.family === family && item?.available
  );
  if (!hasPro) {
    const err = new Error(`Gemini model '${display}' is unavailable for this account`);
    err.status = 402;
    throw err;
  }
}

export function cleanGeminiText(content) {
  if (!content || typeof content !== "string") return "";
  let text = content;
  text = text.replace(/\[Imagen of (.*?)\]/g, "");
  text = text.replace(/http:\/\/googleusercontent\.com\/(?:image_generation|youtube|map)_content\/\d+/g, "");
  text = text.replace(/<!-- end list -->/g, "");
  text = text.replace(INTERNAL_CODE_PATTERN, "");
  text = text.replace(
    /\(https:\/\/www\.google\.com\/(?:search\?q=|url\?sa=E&source=gmail&q=)https?:\/\/(.+?)\)/g,
    (_match, captured) => {
      try {
        const decoded = decodeURIComponent(captured.replace(/\+/g, " "));
        return `(https://${encodeURI(decoded)})`;
      } catch {
        return `(https://${captured})`;
      }
    }
  );
  return text;
}

/**
 * Split a Gemini snapshot into `{ reasoning, content }`, separating `<ctrl94>thought...<ctrl95>`
 * (or `<think>...</think>`) blocks from the final answer text and cleaning internal artifacts.
 */
export function splitGeminiThoughtAndAnswer(rawSnapshot) {
  if (!rawSnapshot || typeof rawSnapshot !== "string") {
    return { reasoning: "", content: "", inThought: false };
  }

  let cursor = 0;
  let reasoning = "";
  let content = "";
  let inThought = false;
  const openTag = "<ctrl94>thought";
  const closeTag = "<ctrl95>";

  while (cursor < rawSnapshot.length) {
    const openIdx = rawSnapshot.indexOf(openTag, cursor);
    if (openIdx === -1) {
      // Also guard against a partial `<ctrl94>` prefix at the very end of the snapshot
      const partialCtrlIdx = rawSnapshot.lastIndexOf("<ctrl9");
      if (partialCtrlIdx >= cursor && rawSnapshot.length - partialCtrlIdx < openTag.length) {
        content += rawSnapshot.slice(cursor, partialCtrlIdx);
      } else {
        content += rawSnapshot.slice(cursor);
      }
      break;
    }

    if (openIdx > cursor) {
      content += rawSnapshot.slice(cursor, openIdx);
    }

    let thoughtStart = openIdx + openTag.length;
    if (rawSnapshot[thoughtStart] === "\r") thoughtStart += 1;
    if (rawSnapshot[thoughtStart] === "\n") thoughtStart += 1;

    const closeIdx = rawSnapshot.indexOf(closeTag, thoughtStart);
    if (closeIdx === -1) {
      inThought = true;
      let ongoingThought = rawSnapshot.slice(thoughtStart);
      const partialClose = ongoingThought.lastIndexOf("<ctrl9");
      if (partialClose !== -1 && ongoingThought.length - partialClose < closeTag.length) {
        ongoingThought = ongoingThought.slice(0, partialClose);
      }
      reasoning += ongoingThought;
      break;
    }

    reasoning += rawSnapshot.slice(thoughtStart, closeIdx);
    cursor = closeIdx + closeTag.length;
  }

  return {
    reasoning: cleanGeminiText(reasoning),
    content: cleanGeminiText(content),
    inThought,
  };
}

export function extractGeminiErrorCode(value) {
  if (typeof value === "string") {
    const match = BARD_ERROR_PATTERN.exec(value) || BARD_ERROR_LOOSE_PATTERN.exec(value);
    if (match) return Number.parseInt(match[1], 10);
    try {
      const parsed = JSON.parse(value);
      return extractGeminiErrorCode(parsed);
    } catch {
      return null;
    }
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const asText = buf.toString("utf8");
    const textCode = extractGeminiErrorCode(asText);
    if (textCode !== null) return textCode;
    return extractProtobufBardErrorCode(buf);
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (value.code === "TOS_NOT_ACCEPTED") return 1040;
    if (typeof value.userVisibleErrorMessage === "string") {
      const m = /\((\d{4})\)\s*$/.exec(value.userVisibleErrorMessage.trim());
      if (m) return Number.parseInt(m[1], 10);
    }
    for (const v of Object.values(value)) {
      const nestedCode = extractGeminiErrorCode(v);
      if (nestedCode !== null) return nestedCode;
    }
    return null;
  }
  if (!Array.isArray(value)) return null;
  if (value.length > 0 && value[0] === "wrb.fr") {
    const code = getNestedValue(value, [5, 2, 0, 1, 0]);
    if (Number.isInteger(code)) return code;
  }
  if (
    value.length >= 2 &&
    typeof value[0] === "string" &&
    value[0].includes("BardErrorInfo") &&
    Array.isArray(value[1]) &&
    Number.isInteger(value[1][0])
  ) {
    return value[1][0];
  }
  for (const item of value) {
    const code = extractGeminiErrorCode(item);
    if (code !== null) return code;
  }
  return null;
}

function extractProtobufBardErrorCode(buf) {
  for (const [, wire, chunk] of pbFields(buf)) {
    if (wire !== 2) continue;
    const text = chunk.toString("utf8");
    if (text.includes("BardErrorInfo")) {
      for (const [subField, subWire, subVal] of pbFields(buf)) {
        if (subField === 2 && subWire === 2) {
          const code = pbIntAt(subVal, [1]);
          if (Number.isInteger(code) && code >= 1000) return code;
        }
      }
      const subCode = extractProtobufBardErrorCode(chunk);
      if (subCode !== null) return subCode;
    }
  }
  return null;
}

export function createGeminiErrorFromCode(code, model) {
  const baseMessage =
    GEMINI_ERROR_MESSAGES[code] || `Gemini rejected the request with error code ${code}`;
  const fullMessage = model ? `${baseMessage}: ${model}` : baseMessage;
  const error = new Error(fullMessage);
  error.geminiErrorCode = code;
  if (code === 1095 || code === 1037 || code === 1060) {
    error.status = 429;
    if (code === 1095) {
      error.retryAfter = 90;
    }
  } else if (code === 1040) {
    error.status = 403;
  } else if (code === 1050 || code === 1052) {
    error.status = 400;
  } else {
    error.status = 502;
  }
  return error;
}

export function checkChannelErrorPayload(payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || []);
  const codeBytes = pbWalk(buf, [2, 1]);
  let statusValue = pbIntAt(buf, [2, 1]);
  if (statusValue === null && codeBytes && codeBytes.length > 0 && codeBytes.length <= 4) {
    statusValue = codeBytes.readUIntBE(0, codeBytes.length);
  }

  let reason = "";
  for (const [, wire, chunk] of pbFields(buf)) {
    if (wire !== 2) continue;
    const text = chunk.toString("utf8");
    if (text.includes("CREDENTIALS_MISSING") || text.includes("UNAUTHENTICATED")) {
      reason = "CREDENTIALS_MISSING";
      break;
    }
  }

  if (statusValue === 401 || statusValue === 403 || reason === "CREDENTIALS_MISSING") {
    throw new ChannelAuthError(
      `Gemini rejected the channel credentials${reason ? ` (${reason})` : ""}; the browser session must be signed in`
    );
  }

  const bardCode = extractGeminiErrorCode(buf);
  if (bardCode !== null) {
    throw createGeminiErrorFromCode(bardCode);
  }
}
