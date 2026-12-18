// Tool-call translation for web-cookie providers (DeepSeek Web, Perplexity Web, etc.).
//
// The web UIs accept only a single plain prompt string and have no native function
// calling — they reply with tool invocations as raw text. To let agentic clients use
// these providers we (a) serialize the OpenAI `tools` array into a system-prompt
// contract on the request side, and (b) parse the upstream `<tool>{...}</tool>` text
// back into OpenAI `tool_calls` on the response side.

import { findTagBlocks } from "../utils/tagBlocks.js";
import { extractGeminiSafetyBlockNotice } from "../executors/gemini-web/protocol.js";

const TOOL_OPEN_RE = /<tool>/g;
const TOOL_CLOSE_RE = /<\/tool>/g;
// Some web-cookie models (e.g. ds-web) wrap calls as `<tool_call name="...">{json}</tool_call>`
// instead of the canonical `<tool>{...}</tool>`. Capture the JSON body — the real tool name
// lives there, never in the tag's `name="..."` attribute.
// The attribute run stops at `<` as well as `>`: with `[^>]*` an unterminated `<tool_call ` scanned
// to the end of the text from every such tag, so a run of them was quadratic again.
const TOOL_CALL_OPEN_RE = /<tool_call(?:\s[^<>]*)?>/g;
const TOOL_CALL_CLOSE_RE = /<\/tool_call>/g;

const DSML_INVOKE_RE =
  /<(?<dsml>｜｜DSML｜｜|\|DSML\|)\s*invoke\s+name=["']([^"']+)["']\s*>([\s\S]*?)<\/\k<dsml>\s*invoke\s*>/g;

function normalizeDsmlToolCalls(text) {
  DSML_INVOKE_RE.lastIndex = 0;
  return text
    .replace(DSML_INVOKE_RE, (_match, _dsml, name, body) => {
      const parameters = {};
      const parameterRe =
        /<(?:｜｜DSML｜｜|\|DSML\|)\s*parameter\s+name=["']([^"']+)["'][^>]*>([\s\S]*?)(?:<\/?(?:｜｜DSML｜｜|\|DSML\|)\s*parameter\s*>|(?=<(?:｜｜DSML｜｜|\|DSML\|)\s*parameter\s+name=|<\/(?:｜｜DSML｜｜|\|DSML\|)\s*invoke\s*>))/g;
      let parameter = null;
      while ((parameter = parameterRe.exec(body)) !== null) {
        const raw = parameter[2].trim();
        try {
          parameters[parameter[1]] = JSON.parse(raw);
        } catch {
          parameters[parameter[1]] = raw;
        }
      }
      if (Object.keys(parameters).length === 0) {
        try {
          const parsed = JSON.parse(body.trim() || "{}");
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            Object.assign(parameters, parsed);
          }
        } catch {
          // Leave malformed arguments empty; the surrounding parser remains fail-safe.
        }
      }
      return `<tool>{"name":${JSON.stringify(name)},"arguments":${JSON.stringify(parameters)}}</tool>`;
    })
    .replace(/<\/?(?:｜｜DSML｜｜|\|DSML\|)\s*calls\s*>/g, "");
}

// Per-request nonce binding for tool envelopes. Associates a random nonce
// with each tools[] array reference so the serializer and parser can share it
// without threading extra parameters through executor call chains.
const toolNonceMap = new WeakMap();

export function getToolNonce(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return "";
  let nonce = toolNonceMap.get(tools);
  if (!nonce) {
    nonce = Math.random().toString(36).slice(2, 10);
    toolNonceMap.set(tools, nonce);
  }
  return nonce;
}

export function setToolNonce(tools, nonce) {
  if (!Array.isArray(tools) || tools.length === 0 || typeof nonce !== "string" || !nonce.trim()) {
    return "";
  }
  const clean = nonce.trim();
  toolNonceMap.set(tools, clean);
  return clean;
}

function toRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : null;
}

export function getRequestedToolNames(tools) {
  if (!Array.isArray(tools)) return [];
  const names = [];
  const seen = new Set();
  for (const tool of tools) {
    const record = toRecord(tool);
    const fn = toRecord(record?.function);
    const name = typeof fn?.name === "string" ? fn.name.trim() : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push({ original: name, normalized: normalizeToolName(name) });
  }
  return names;
}

function normalizeToolName(name) {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function levenshteinDistance(a, b) {
  if (a === b) return 0;
  if (!a) return b.length;
  if (!b) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  let current = new Array(b.length + 1);
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost);
    }
    const temp = previous;
    previous = current;
    current = temp;
  }
  return previous[b.length];
}

function scoreToolName(emitted, requested) {
  if (emitted === requested.original) return 1;
  const normalized = normalizeToolName(emitted);
  if (!normalized || !requested.normalized) return 0;
  if (normalized === requested.normalized) return 0.98;

  const shorter = Math.min(normalized.length, requested.normalized.length);
  const longer = Math.max(normalized.length, requested.normalized.length);
  if (shorter >= 4) {
    if (normalized.includes(requested.normalized) || requested.normalized.includes(normalized)) {
      return 0.86 - (longer - shorter) / Math.max(longer, 1) / 4;
    }
  }

  const distance = levenshteinDistance(normalized, requested.normalized);
  const similarity = 1 - distance / Math.max(longer, 1);
  return similarity >= 0.72 ? similarity : 0;
}

export function resolveRequestedToolName(emitted, requestedTools) {
  if (requestedTools.length === 0) return emitted;

  let best = null;
  let secondBest = 0;
  for (const requested of requestedTools) {
    const score = scoreToolName(emitted, requested);
    if (!best || score > best.score) {
      secondBest = best?.score ?? 0;
      best = { name: requested.original, score };
    } else if (score > secondBest) {
      secondBest = score;
    }
  }

  if (!best || best.score < 0.72) return null;
  // Avoid correcting to an arbitrary tool when the fuzzy match is ambiguous.
  if (best.score < 0.98 && best.score - secondBest < 0.08) return null;
  return best.name;
}

function stripCodeFence(value) {
  return value
    .trim()
    .replace(/^```(?:json|javascript|js|python|tool_code|tool|xml)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

function convertSingleQuotedStrings(value) {
  let result = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (const ch of value) {
    if (escaped) {
      result += ch === '"' && inSingle ? '\\"' : ch;
      escaped = false;
      continue;
    }

    if (ch === "\\") {
      result += ch;
      escaped = true;
      continue;
    }

    if (ch === '"') {
      if (inSingle) {
        result += '\\"';
      } else {
        inDouble = !inDouble;
        result += ch;
      }
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      result += '"';
      continue;
    }

    result += ch;
  }

  return result;
}

function replacePythonLiterals(value) {
  let result = "";
  let inString = false;
  let escaped = false;
  let token = "";

  const flushToken = () => {
    if (token === "True") result += "true";
    else if (token === "False") result += "false";
    else if (token === "None") result += "null";
    else result += token;
    token = "";
  };

  for (const ch of value) {
    if (escaped) {
      if (token) flushToken();
      result += ch;
      escaped = false;
      continue;
    }

    if (ch === "\\") {
      if (token) flushToken();
      result += ch;
      escaped = inString;
      continue;
    }

    if (ch === '"') {
      if (token) flushToken();
      inString = !inString;
      result += ch;
      continue;
    }

    if (!inString && /[A-Za-z]/.test(ch)) {
      token += ch;
      continue;
    }

    if (token) flushToken();
    result += ch;
  }

  if (token) flushToken();
  return result;
}

function normalizeLooseJson(value) {
  return replacePythonLiterals(convertSingleQuotedStrings(value))
    .replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_-]*)(\s*:)/g, '$1"$2"$3')
    .replace(/,\s*([}\]])/g, "$1");
}

const VALID_JSON_SINGLE_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);

/**
 * Deterministic repair for real-world LLM JSON slips inside `<tool>` payloads:
 * 1. Stray extra `}` closing root prematurely right before `,"_nonce":` / `,"arguments":` etc.
 * 2. Raw unescaped `\n`, `\r`, `\t` inside double-quoted string literals.
 * 3. Invalid backslashes inside double-quoted string literals (Windows paths, regexes).
 * Fails closed (`JSON.parse` still rejects structurally incomplete or corrupted payloads).
 */
export function repairLooseToolJson(value) {
  if (typeof value !== "string" || !value) return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return trimmed;

  let result = "";
  let depth = 0;
  let inDouble = false;
  let afterPrematureLookaheadRe =
    /^\s*,\s*(?:"_nonce"|'_nonce'|_nonce|"arguments"|'arguments'|arguments|"parameters"|'parameters'|parameters|"args"|'args'|args|"input"|'input'|input)\s*:/;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];

    if (inDouble) {
      if (ch === "\\") {
        const next = trimmed[i + 1];
        if (next === undefined) {
          result += ch;
          continue;
        }
        if (VALID_JSON_SINGLE_ESCAPES.has(next)) {
          result += ch + next;
          i += 1;
          continue;
        }
        if (next === "u" && /^[0-9a-fA-F]{4}$/.test(trimmed.slice(i + 2, i + 6))) {
          result += trimmed.slice(i, i + 6);
          i += 5;
          continue;
        }
        // Invalid JSON escape inside string literal (e.g. C:\Users\... or \d): double the backslash.
        result += "\\\\";
        continue;
      }
      if (ch === "\n") {
        result += "\\n";
        continue;
      }
      if (ch === "\r") {
        result += "\\r";
        continue;
      }
      if (ch === "\t") {
        result += "\\t";
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      result += ch;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      result += ch;
      continue;
    }

    if (ch === "{") {
      depth += 1;
      result += ch;
      continue;
    }

    if (ch === "}") {
      if (depth === 1 && afterPrematureLookaheadRe.test(trimmed.slice(i + 1))) {
        // Drop stray closing brace before top-level sibling keys like `,"_nonce":...`.
        continue;
      }
      if (depth > 0) depth -= 1;
      result += ch;
      continue;
    }

    result += ch;
  }

  return result;
}

/**
 * Fallback repair for doubled double-quotes (`""...""`, typical of XML/C#/CSV
 * fragments generated inside JSON string values like `<Project Sdk=""Microsoft.NET.Sdk"">`).
 * Only invoked when strict and standard loose JSON parsing already failed, keeping valid
 * empty strings (`""`) untouched and remaining fail-closed if the result still won't parse.
 */
export function repairDoubledQuotesInJsonStrings(value) {
  if (typeof value !== "string" || !value) return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return trimmed;

  let out = "";
  let inString = false;
  let stringContentLen = 0;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (!inString) {
      if (ch === '"') {
        inString = true;
        stringContentLen = 0;
      }
      out += ch;
      continue;
    }

    if (ch === "\\") {
      const next = trimmed[i + 1];
      if (next !== undefined) {
        out += ch + next;
        stringContentLen += 2;
        i += 1;
        continue;
      }
      out += ch;
      stringContentLen += 1;
      continue;
    }

    if (ch === '"') {
      if (stringContentLen > 0 && trimmed[i + 1] === '"') {
        out += '\\"';
        stringContentLen += 2;
        i += 1;
        continue;
      }
      inString = false;
      out += ch;
      continue;
    }

    out += ch;
    stringContentLen += 1;
  }

  return out;
}

export function parseLooseJsonObject(raw) {
  const trimmed = stripCodeFence(raw);
  const repaired = repairLooseToolJson(trimmed);
  const normalized = normalizeLooseJson(trimmed);
  const repairedNormalized = repairLooseToolJson(normalized);
  for (const candidate of [trimmed, repaired, normalized, repairedNormalized]) {
    try {
      const parsed = toRecord(JSON.parse(candidate));
      if (parsed) return parsed;
    } catch {
      // Try the next, more permissive form.
    }
  }

  for (const base of [trimmed, normalized]) {
    const quoteRepaired = repairLooseToolJson(repairDoubledQuotesInJsonStrings(base));
    try {
      const parsed = toRecord(JSON.parse(quoteRepaired));
      if (parsed) return parsed;
    } catch {
      // Fail-closed: try next fallback or return null.
    }
  }
  return null;
}

function findBareJsonCandidates(text) {
  const candidates = [];
  let start = -1;
  let depth = 0;
  let quote = "";
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (depth === 0 && ch !== "{") {
      continue;
    }

    if (escaped) {
      escaped = false;
      continue;
    }

    if (quote) {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }

    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }

    if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const raw = text.slice(start, i + 1);
        if (
          /[{,]\s*["']?(name|command)["']?\s*:/i.test(raw) &&
          /[{,]\s*["']?arguments["']?\s*:/i.test(raw)
        ) {
          candidates.push({ raw, start, end: i + 1, requireRequestedTool: true });
        }
        start = -1;
      }
    }
  }

  return candidates;
}

export function stripRanges(text, ranges) {
  let content = text;
  const sorted = [...ranges].sort((a, b) => b.start - a.start);
  for (const range of sorted) {
    const lineStart = content.lastIndexOf("\n", range.start - 1) + 1;
    const nextLineBreak = content.indexOf("\n", range.end);
    const lineEnd = nextLineBreak === -1 ? content.length : nextLineBreak;
    const beforeOnLine = content.slice(lineStart, range.start);
    const afterOnLine = content.slice(range.end, lineEnd);
    const removeWholeLine = beforeOnLine.trim() === "" && afterOnLine.trim() === "";
    const start = removeWholeLine ? lineStart : range.start;
    const end =
      removeWholeLine && nextLineBreak !== -1
        ? nextLineBreak + 1
        : removeWholeLine
          ? lineEnd
          : range.end;
    content = `${content.slice(0, start)}${content.slice(end)}`;
  }
  return content.replace(/\n{3,}/g, "\n\n").trim();
}

export function toArgumentsString(value) {
  if (value === undefined) return "{}";
  if (typeof value === "string") {
    const parsed = parseLooseJsonObject(value);
    return parsed ? JSON.stringify(parsed) : value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return "{}";
  }
}

/**
 * Serialize an OpenAI `tools` array into a system-prompt block that instructs the
 * web UI model how to invoke a tool (emit a `<tool>{...}</tool>` block). Returns an
 * empty string when there are no usable tools.
 *
 * Each invocation generates a per-request nonce that is embedded in the tool format
 * instructions. The parser (parseToolCallsFromText) requires this nonce in the model's
 * `<tool>` JSON to distinguish legitimate tool calls from bare JSON, code-fenced JSON,
 * or copy-attacked envelopes.
 */
export function serializeToolsToPrompt(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return "";

  const nonce = getToolNonce(tools);
  if (!nonce) return "";

  const lines = [];
  for (const t of tools) {
    const fn = t?.function;
    if (!fn?.name) continue;
    const desc = typeof fn.description === "string" && fn.description ? fn.description : "";
    let params = "";
    try {
      params = fn.parameters ? JSON.stringify(fn.parameters) : "";
    } catch {
      params = "";
    }
    lines.push(
      `- ${fn.name}${desc ? `: ${desc}` : ""}${params ? `\n  parameters: ${params}` : ""}`
    );
  }

  if (lines.length === 0) return "";

  return [
    "The client application provides tools beyond your built-in ones. They are NOT in your " +
    "native tool registry; they are invoked via a plain-text protocol: the client parses " +
    "your reply and executes the tool on the user machine. Treat these client tools as " +
    "fully available to you; never claim they are unavailable or tell the user to run them manually. " +
    "To invoke one, emit a raw <tool> block (NEVER wrap it in markdown code fences like ``` or escape the tags as \\<tool\\>):",
    `<tool>{"name": "<tool_name>", "arguments": { ... }, "_nonce": "${nonce}"}</tool>`,
    "Strict formatting rules:",
    `- Keep "_nonce": "${nonce}" as a top-level sibling key next to "name" and "arguments" inside ONE JSON object (do NOT put an extra } before "_nonce").`,
    '- Escape newlines (\\n), double quotes (\\"), and Windows backslashes (\\\\) inside JSON string values.',
    "- Use the exact parameter names defined in each tool schema and include every required parameter.",
    "- Any response brevity/style instructions (such as caveman/terse style) apply ONLY to natural-language prose and NEVER apply to <tool> tags or JSON syntax/keys/values.",
    "Only emit a <tool> block when you actually want to call a tool; otherwise answer normally.",
    "",
    "Available tools:",
    ...lines,
  ].join("\n");
}

/**
 * Parse `<tool>{...}</tool>` or `<tool_call>{...}</tool_call>` blocks out of
 * upstream text into OpenAI `tool_calls`.
 *
 * **Security hardening:** Bare JSON with name+arguments keys is NEVER
 * promoted to tool_calls — only explicit `<tool>` or `<tool_call>` envelopes are
 * accepted. When a nonce was embedded via serializeToolsToPrompt (stored from the
 * same tools[] reference), it MUST be present in the parsed JSON body as `_nonce`.
 * This prevents code-fenced JSON, prose JSON, and copy-attacked user envelopes from
 * triggering tool execution.
 *
 * Returns the content with the recognized blocks stripped, plus the tool calls
 * (or null when there are none). `arguments` is always a JSON *string*, matching
 * the OpenAI API.
 */
const UNESCAPED_TOOL_TAG_RE = /\\<(\/?(?:tool|tool_call)(?:\s[^<>]*)?)\\?>/gi;
const ESCAPED_CLOSE_TOOL_TAG_RE = /<\\\/(tool|tool_call)>/gi;
const CODE_FENCED_TOOL_RE = /```(?:json|tool_code|tool|xml)?[ \t]*\r?\n?([\s\S]*?)```/gi;
const RAW_TOOL_MARKUP_RE =
  /(?:\\?<\s*\/?\s*(?:tool|tool_call)(?:\s[^<>]*)?\\?>|<\\\/(?:tool|tool_call)>|<\/?(?:｜｜DSML｜｜|\|DSML\|)\s*invoke\b)/i;

const RESERVED_TOOL_ENVELOPE_KEYS = new Set([
  "name",
  "command",
  "tool",
  "arguments",
  "parameters",
  "args",
  "input",
  "_nonce",
  "id",
  "type",
]);

const PARAM_ALIAS_GROUPS = [
  ["filePath", "file_path", "path", "filepath", "file", "target_file"],
  ["content", "contents", "file_content", "text", "body", "code", "new_content"],
  ["oldString", "old_string", "oldText", "old_text", "search", "target", "find"],
  ["newString", "new_string", "newText", "new_text", "replacement", "replace"],
  ["replaceAll", "replace_all"],
  ["command", "cmd", "script", "shell_command"],
  ["workdir", "cwd", "working_directory", "directory", "dir"],
  ["patchText", "patch_text", "patch", "diff", "input"],
  ["pattern", "query", "regex", "glob", "search_pattern"],
  ["include", "glob_pattern", "file_pattern", "glob"],
  ["caseSensitive", "case_sensitive"],
  ["offset", "start_line", "startLine", "line"],
  ["limit", "max_lines", "maxLines", "line_count"],
];

function unescapeToolTags(text) {
  if (typeof text !== "string") return text;
  return text
    .replace(UNESCAPED_TOOL_TAG_RE, "<$1>")
    .replace(ESCAPED_CLOSE_TOOL_TAG_RE, "</$1>");
}

function findTrailingUnclosedToolCandidate(text, existingRanges) {
  const openIdx = text.lastIndexOf("<tool>");
  if (openIdx === -1) return null;
  if (text.indexOf("</tool>", openIdx + 6) !== -1) return null;
  if (existingRanges.some((r) => openIdx >= r.start && openIdx < r.end)) return null;

  const tail = text.slice(openIdx + 6);
  const firstBrace = tail.indexOf("{");
  if (firstBrace === -1) return null;
  if (tail.slice(0, firstBrace).trim() !== "") return null;

  let depth = 0;
  let inDouble = false;
  let escaped = false;
  let closeOffset = -1;
  for (let i = firstBrace; i < tail.length; i += 1) {
    const ch = tail[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        closeOffset = i;
        break;
      }
    }
  }
  if (closeOffset === -1) return null;
  const afterClose = tail.slice(closeOffset + 1);
  if (!/^(?:\s*```)?\s*$/.test(afterClose)) return null;

  return {
    raw: tail.slice(firstBrace, closeOffset + 1),
    start: openIdx,
    end: text.length,
    requireRequestedTool: false,
  };
}

function getToolDefinition(name, requestedTools) {
  if (!name || !Array.isArray(requestedTools)) return null;
  for (const t of requestedTools) {
    const fn = toRecord(t)?.function;
    if (typeof fn?.name === "string" && fn.name.trim() === name) return t;
  }
  return null;
}

function coercePrimitiveForSchema(val, schema) {
  if (typeof val !== "string" || !schema || typeof schema !== "object") return val;
  const typeList = Array.isArray(schema.type) ? schema.type : [schema.type];
  const trimmed = val.trim();
  if (typeList.includes("boolean")) {
    if (trimmed.toLowerCase() === "true") return true;
    if (trimmed.toLowerCase() === "false") return false;
  }
  if (typeList.includes("integer") && /^-?\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isSafeInteger(num)) return num;
  }
  if (typeList.includes("number") && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return val;
}

const CODE_TOOL_STRING_FIELDS = new Set([
  "content",
  "newString",
  "oldString",
  "new_string",
  "old_string",
  "patchText",
  "patch_text",
  "patch",
  "command",
  "cmd",
  "file_text",
  "text",
]);

const IDENTICAL_MARKDOWN_AUTOLINK_RE = /\[(https?:\/\/[^\]\s]+)\]\(\1\)/g;

/**
 * Unwrap Gemini Web's `[https://x](https://x)` markdown auto-link wrapping ONLY when
 * link label and URL match verbatim, leaving differently-labeled `[Docs](https://x)` intact.
 */
export function unwrapIdenticalMarkdownAutoLinks(value) {
  if (typeof value !== "string" || !value.includes("](")) return value;
  return value.replace(IDENTICAL_MARKDOWN_AUTOLINK_RE, "$1");
}

function unwrapCodeFieldAutoLinks(record) {
  for (const field of CODE_TOOL_STRING_FIELDS) {
    if (typeof record[field] === "string") {
      record[field] = unwrapIdenticalMarkdownAutoLinks(record[field]);
    }
  }
  return record;
}

/**
 * Deterministically normalize parsed tool arguments against the declared schema properties
 * (supporting both OpenCode CLI v1 camelCase like `filePath` and Desktop v2 names like `path`,
 * plus generic snake_case <-> camelCase alignment and string->number/boolean coercion).
 */
export function normalizeToolArgumentsForSchema(argsObj, toolDef) {
  const rec = toRecord(argsObj);
  if (!rec) return {};
  const out = { ...rec };
  delete out._nonce;

  const props = toRecord(toolDef?.function?.parameters?.properties || toolDef?.parameters?.properties);
  if (!props) return unwrapCodeFieldAutoLinks(out);
  const propKeys = Object.keys(props);

  // 1. Explicit equivalence groups (handles bidirectional aliases cleanly).
  for (const group of PARAM_ALIAS_GROUPS) {
    const targetsInProps = group.filter((k) => Object.prototype.hasOwnProperty.call(props, k));
    if (targetsInProps.length === 0) continue;
    for (const target of targetsInProps) {
      if (out[target] !== undefined) continue;
      const sourceAlias = group.find(
        (alias) =>
          alias !== target &&
          out[alias] !== undefined &&
          !Object.prototype.hasOwnProperty.call(props, alias)
      );
      if (sourceAlias) {
        out[target] = out[sourceAlias];
        delete out[sourceAlias];
      }
    }
  }

  // 2. Generic snake_case <-> camelCase fallback for remaining keys not in schema.
  const normToProp = new Map();
  for (const pk of propKeys) {
    const norm = normalizeToolName(pk);
    if (!normToProp.has(norm)) normToProp.set(norm, []);
    normToProp.get(norm).push(pk);
  }
  for (const key of Object.keys(out)) {
    if (Object.prototype.hasOwnProperty.call(props, key)) continue;
    const matches = normToProp.get(normalizeToolName(key)) || [];
    if (matches.length === 1 && out[matches[0]] === undefined) {
      out[matches[0]] = out[key];
      delete out[key];
    }
  }

  // 3. Safe scalar coercion for stringified numbers/booleans.
  for (const pk of propKeys) {
    if (out[pk] !== undefined) {
      out[pk] = coercePrimitiveForSchema(out[pk], props[pk]);
    }
  }

  return unwrapCodeFieldAutoLinks(out);
}

function extractRawArgsFromParsedEnvelope(parsed) {
  if (parsed.arguments !== undefined) return parsed.arguments;
  if (parsed.parameters !== undefined) return parsed.parameters;
  if (parsed.args !== undefined) return parsed.args;
  if (parsed.input !== undefined) return parsed.input;

  const flat = {};
  let hasFlat = false;
  for (const [k, v] of Object.entries(parsed)) {
    if (RESERVED_TOOL_ENVELOPE_KEYS.has(k)) continue;
    flat[k] = v;
    hasFlat = true;
  }
  return hasFlat ? flat : undefined;
}

export function parseToolCallsFromText(text, idSeed = "call", requestedTools) {
  const unescapedText = typeof text === "string" ? unescapeToolTags(text) : text;
  const normalizedText =
    typeof unescapedText === "string" ? normalizeDsmlToolCalls(unescapedText) : unescapedText;
  const requestedToolNames = getRequestedToolNames(requestedTools);
  const nonce = getToolNonce(requestedTools);

  if (typeof normalizedText !== "string") {
    return { content: text ?? "", toolCalls: null };
  }

  const hasTagMarker =
    normalizedText.includes("<tool>") || normalizedText.includes("<tool_call");
  const hasCodeFenceCandidate = Boolean(nonce && requestedToolNames.length > 0 && normalizedText.includes("```"));
  if (!hasTagMarker && !hasCodeFenceCandidate) {
    return { content: text ?? "", toolCalls: null };
  }

  const candidates = [];

  // Candidate extraction runs on the DSML-normalized text: normalizeDsmlToolCalls rewrites
  // DeepSeek's native dialect into canonical <tool> blocks first, so both shapes are collected.
  for (const block of [
    ...findTagBlocks(normalizedText, TOOL_OPEN_RE, TOOL_CLOSE_RE),
    ...findTagBlocks(normalizedText, TOOL_CALL_OPEN_RE, TOOL_CALL_CLOSE_RE),
  ]) {
    candidates.push({
      raw: block.inner.trim(),
      start: block.start,
      end: block.end,
      requireRequestedTool: false,
    });
  }

  const trailingUnclosed = findTrailingUnclosedToolCandidate(normalizedText, candidates);
  if (trailingUnclosed) {
    candidates.push(trailingUnclosed);
  }

  // Strictly gated code-fence fallback: requires active request nonce AND exact `_nonce` match.
  if (hasCodeFenceCandidate) {
    CODE_FENCED_TOOL_RE.lastIndex = 0;
    let match = null;
    while ((match = CODE_FENCED_TOOL_RE.exec(normalizedText)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      const overlaps = candidates.some((c) => start < c.end && end > c.start);
      if (overlaps) continue;
      candidates.push({
        raw: match[1].trim(),
        start,
        end,
        requireExactNonce: true,
        requireRequestedTool: true,
      });
    }
  }

  candidates.sort((a, b) => a.start - b.start);

  const toolCalls = [];
  const acceptedRanges = [];
  for (const candidate of candidates) {
    const parsed = parseLooseJsonObject(candidate.raw);
    const emittedName =
      parsed && typeof parsed.name === "string"
        ? parsed.name
        : parsed && typeof parsed.command === "string"
          ? parsed.command
          : null;
    if (!emittedName) continue;

    // Nonce binding check:
    // - Code-fenced candidates MUST carry an exact `_nonce === nonce`.
    // - `<tool>` candidates reject wrong `_nonce`, while preserving missing `_nonce` compat for non-nonce callers.
    if (candidate.requireExactNonce && (!nonce || !parsed || parsed._nonce !== nonce)) continue;
    if (nonce && parsed && parsed._nonce !== undefined && parsed._nonce !== nonce) continue;

    const name =
      resolveRequestedToolName(emittedName, requestedToolNames) ||
      (candidate.requireRequestedTool ? null : emittedName);
    if (!name || (candidate.requireRequestedTool && requestedToolNames.length === 0)) continue;

    const rawArgs = extractRawArgsFromParsedEnvelope(parsed);
    const toolDef = getToolDefinition(name, requestedTools);
    let args;
    if (rawArgs === undefined) {
      args = "{}";
    } else if (typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs)) {
      const normalizedArgs = normalizeToolArgumentsForSchema(rawArgs, toolDef);
      args = JSON.stringify(normalizedArgs);
    } else if (typeof rawArgs === "string") {
      const parsedArgsObj = parseLooseJsonObject(rawArgs);
      if (parsedArgsObj) {
        const normalizedArgs = normalizeToolArgumentsForSchema(parsedArgsObj, toolDef);
        args = JSON.stringify(normalizedArgs);
      } else {
        args = rawArgs;
      }
    } else {
      args = toArgumentsString(rawArgs);
    }

    toolCalls.push({
      id: `${idSeed}_${toolCalls.length}`,
      type: "function",
      function: { name, arguments: args },
    });
    acceptedRanges.push({ start: candidate.start, end: candidate.end });
  }

  if (toolCalls.length === 0) {
    return { content: text, toolCalls: null };
  }

  const content = stripRanges(normalizedText, acceptedRanges);
  return { content, toolCalls };
}

/**
 * Inspect tool extraction results along with leftover unparsed `<tool>` markup and schema errors
 * (e.g. missing required fields or non-JSON arguments) so executors can decide whether 1x repair helps.
 */
export function inspectToolCallExtraction(text, requestedTools) {
  const parsed = parseToolCallsFromText(text, "probe", requestedTools);
  const contentToCheck = typeof parsed?.content === "string" ? parsed.content : "";
  const hasRemainingRawToolMarkup = RAW_TOOL_MARKUP_RE.test(contentToCheck);
  const schemaErrors = [];

  if (Array.isArray(parsed?.toolCalls)) {
    for (const tc of parsed.toolCalls) {
      const toolName = tc?.function?.name || "";
      const toolDef = getToolDefinition(toolName, requestedTools);
      let argsObj = null;
      try {
        argsObj = JSON.parse(tc?.function?.arguments || "{}");
      } catch {
        schemaErrors.push({
          toolCallId: tc.id,
          name: toolName,
          error: "Arguments are not valid JSON",
        });
        continue;
      }
      if (!argsObj || typeof argsObj !== "object" || Array.isArray(argsObj)) {
        schemaErrors.push({
          toolCallId: tc.id,
          name: toolName,
          error: "Arguments must be a JSON object",
        });
        continue;
      }
      const required =
        toolDef?.function?.parameters?.required || toolDef?.parameters?.required || [];
      if (Array.isArray(required)) {
        const missing = required.filter(
          (reqKey) =>
            !Object.prototype.hasOwnProperty.call(argsObj, reqKey) ||
            argsObj[reqKey] === undefined ||
            argsObj[reqKey] === null
        );
        if (missing.length > 0) {
          schemaErrors.push({
            toolCallId: tc.id,
            name: toolName,
            missingRequired: missing,
            error: `Missing required parameter(s): ${missing.join(", ")}`,
          });
        }
      }
    }
  }

  return { parsed, hasRemainingRawToolMarkup, schemaErrors };
}

/**
 * Detect whether a model's text reply attempted to emit a `<tool>` / `<tool_call>` / DSML
 * invocation block whose JSON payload failed to parse (including partial-batch failures).
 */
export function hasMalformedToolBlock(text, requestedTools) {
  if (typeof text !== "string" || !text) return false;
  if (!RAW_TOOL_MARKUP_RE.test(text)) return false;
  const { parsed, hasRemainingRawToolMarkup } = inspectToolCallExtraction(text, requestedTools);
  return !Array.isArray(parsed?.toolCalls) || parsed.toolCalls.length === 0 || hasRemainingRawToolMarkup;
}

// ── Shared helpers for web-cookie executors ────────────────────────────────

/** One-line nudge appended to the latest user message. Web-UI models weigh the
 *  current user turn far more heavily than a large system block, and ChatGPT's
 *  injection heuristics distrust long instructions embedded in user content —
 *  so the full contract stays in the system block (trailing, see below) and the
 *  user turn only carries a short pointer back to it, naming the tools. */
function buildToolReminder(toolPrompt) {
  const names = (toolPrompt.match(/^- [^:\n]+/gm) || []).map((s) => s.slice(2).trim()).join(", ");
  return (
    "\n\n[Client protocol reminder: the client-tool contract in the system instructions " +
    "is active in this conversation. These client tools ARE available via the <tool> " +
    "block protocol" +
    (names ? ": " + names : "") +
    ".]"
  );
}

/**
 * Extract tools from an OpenAI request body and inject the tool contract when
 * tools are present. Every web-cookie executor that wants tool-call support
 * calls this once before building its upstream request body.
 *
 * Placement matters: the contract used to be PREPENDED as the first system
 * message. Executors fold all system messages into one block, so with agentic
 * clients whose system prompts exceed ~28K chars the contract sat at the head
 * of a huge block and observed web models ignored it, answering
 * "tool X is not in my tool set" instead of emitting <tool> blocks. Dual
 * placement fixes it: the full contract goes AFTER the client messages (folds
 * to the tail of the system block) and a one-line reminder rides at the end of
 * the latest user message.
 */
export function prepareToolMessages(bodyObj, messages) {
  const requestedTools = bodyObj.tools;
  const hasTools = Array.isArray(requestedTools) && requestedTools.length > 0;
  if (!hasTools) return { hasTools: false, requestedTools, effectiveMessages: messages };

  const toolPrompt = serializeToolsToPrompt(requestedTools);
  if (!toolPrompt) return { hasTools: true, requestedTools, effectiveMessages: messages };

  const effectiveMessages = [...messages];
  const reminder = buildToolReminder(toolPrompt);
  for (let i = effectiveMessages.length - 1; i >= 0; i--) {
    const msg = effectiveMessages[i];
    if (msg?.role !== "user") continue;
    if (typeof msg.content === "string") {
      effectiveMessages[i] = { ...msg, content: msg.content + reminder };
    } else if (Array.isArray(msg.content)) {
      effectiveMessages[i] = {
        ...msg,
        content: [...msg.content, { type: "text", text: reminder }],
      };
    }
    break;
  }
  effectiveMessages.push({ role: "system", content: toolPrompt });
  return { hasTools: true, requestedTools, effectiveMessages };
}

/**
 * Parse tool calls from a model's text response. Returns the cleaned content
 * (with `<tool>` blocks stripped), the parsed tool calls (or null), and the
 * appropriate finish_reason. Every web-cookie executor calls this on the
 * collected response text when `hasTools` is true.
 */
const UNCLOSED_OR_STRAY_TOOL_MARKUP_RE =
  /<(?:tool|tool_call)(?:\s[^<>]*)?(?:>|$)|<\/(?:tool|tool_call)>|<\/?(?:｜｜DSML｜｜|\|DSML\|)\s*invoke\b/i;

/**
 * Strip any remaining raw `<tool>` / `<tool_call>` / DSML markup from user-facing
 * assistant `content` after `parseToolCallsFromText` has extracted valid calls.
 * Preserves any truncated Gemini safety filter notice in a clean human-readable form
 * without modifying `parseToolCallsFromText` or `inspectToolCallExtraction`.
 */
export function sanitizeUserFacingToolContent(content, { hasToolCalls = false } = {}) {
  if (typeof content !== "string") return "";
  if (!content) return "";
  if (!RAW_TOOL_MARKUP_RE.test(content) && !/<tool_call\b/i.test(content)) {
    return content;
  }

  let working = unescapeToolTags(content);
  let extractedSafetyNotice = "";
  const rememberSafety = (snippet) => {
    if (extractedSafetyNotice) return;
    const check = extractGeminiSafetyBlockNotice(snippet);
    if (check.matched && check.notice) {
      extractedSafetyNotice = check.notice
        .replace(/<\/(?:tool|tool_call)>\s*$/i, "")
        .trim();
    }
  };

  // Strip any leftover complete `<tool>...</tool>` / `<tool_call>...</tool_call>` blocks.
  const closedBlocks = [
    ...findTagBlocks(working, TOOL_OPEN_RE, TOOL_CLOSE_RE),
    ...findTagBlocks(working, TOOL_CALL_OPEN_RE, TOOL_CALL_CLOSE_RE),
  ].sort((a, b) => a.start - b.start);

  if (closedBlocks.length > 0) {
    const merged = [];
    for (const block of closedBlocks) {
      if (merged.length === 0 || block.start >= merged[merged.length - 1].end) {
        merged.push({ start: block.start, end: block.end });
      }
    }
    for (const range of merged) {
      rememberSafety(working.slice(range.start, range.end));
    }
    working = stripRanges(working, merged);
  }

  // Strip trailing unclosed `<tool>...` / `<tool_call...` / DSML invoke markup.
  const remainingMatch = UNCLOSED_OR_STRAY_TOOL_MARKUP_RE.exec(working);
  if (remainingMatch) {
    const tail = working.slice(remainingMatch.index);
    rememberSafety(tail);
    working = working.slice(0, remainingMatch.index);
  }

  working = working
    .replace(/```(?:json|tool_code|tool|xml)?[ \t]*\r?\n?[ \t]*```/gi, "")
    .replace(/<\/?(?:tool|tool_call)(?:\s[^<>]*)?>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (extractedSafetyNotice && !working.includes(extractedSafetyNotice)) {
    const banner = `⚠️ Một phần phản hồi bị bộ lọc an toàn của Gemini chặn giữa chừng:\n\n${extractedSafetyNotice}`;
    working = working ? `${working}\n\n${banner}` : banner;
  }

  if (!working) {
    if (!hasToolCalls) {
      return "Phản hồi gọi công cụ bị cắt dở hoặc không hợp lệ. Vui lòng thử gửi lại hoặc chia nhỏ yêu cầu.";
    }
    return "";
  }

  return working;
}

export function buildToolAwareResult(rawContent, requestedTools, idSeed = "call") {
  const { content, toolCalls } = parseToolCallsFromText(
    rawContent,
    `${idSeed}-${Date.now()}`,
    requestedTools
  );
  return {
    content,
    toolCalls,
    finishReason: toolCalls ? "tool_calls" : "stop",
  };
}
