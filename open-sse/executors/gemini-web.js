// GeminiWebExecutor — Gemini Web Session Provider
//
// Chat completions (`execute`) run directly over Google Gemini's HTTP WebChannel
// `processSession` protocol (`geminiweb-pa.clients6.google.com/v1/processSession`)
// with per-account `/app` bootstrap, `otAQ7b` model discovery, thinking levels
// (`Low=1`, `Medium=4`, `High=2`), vision image uploads, prompt-emulated tool
// calling, background `__Secure-1PSIDTS` cookie rotation, and multi-turn session
// affinity.
//
// Image generation (`generateMedia`) retains the Playwright flow for `gemini-image`.

import crypto from "node:crypto";
import { BaseExecutor } from "./base.js";
import { SSE_DONE, SSE_HEADERS_NO_BUFFER } from "../utils/sseConstants.js";
import {
  isMissingBrowserExecutable,
  resolveSystemChromeExecutable,
  launchChromiumWithFallback,
} from "./browserExecutableCheck.js";
import { loadRuntimeDep } from "../services/lazyRuntime.js";
import {
  normalizeGeminiCookieInput,
  parseGeminiCookieMap,
  serializeCookieMap,
} from "../utils/geminiCookies.js";
import { toPlaywrightCookies } from "../utils/webCookieAuth.js";
import {
  getToolNonce,
  hasMalformedToolBlock,
  inspectToolCallExtraction,
  parseToolCallsFromText,
  prepareToolMessages,
  setToolNonce,
} from "../translator/webTools.js";
import { buildToolModeResponse } from "./chatgptWebTools.js";
import { buildImagePrompt, waitForGeminiImage } from "./gemini-web/imageGen.js";
import {
  beginAccountTurn,
  ensureAccountReady,
  fetchAccountMetadata,
  invalidateAccountMetadata,
  isDeltaCooldownActive,
  recordDeltaSuccess,
  recordDeltaTimeout,
} from "./gemini-web/accountState.js";
import {
  ensureCleanupSweeperStarted,
  runCleanupPass,
  scheduleImmediateCidCleanup,
} from "./gemini-web/sessionCleanup.js";
import {
  buildActiveTaskAnchor,
  compactHandoffMessages,
  extractSessionGoalSummary,
} from "./gemini-web/contextOptimizer.js";
import {
  ChannelAuthError,
  DEFAULT_THINKING_LEVEL,
  DEFAULT_THINKING_LEVEL_IDS,
  extractGeminiSafetyBlockNotice,
  getThinkingLevelsForModel,
  PROCESS_SESSION_URL,
  resolveAccountModel,
  resolveClientModelId,
  resolveLegacyModel,
  resolveThinkingLevelId,
  splitPublicModel,
  THINKING_LEVEL_ALIASES,
  THINKING_LEVELS,
  validateModelAccess,
} from "./gemini-web/protocol.js";
import {
  clearConnectionConversationState,
  computeConversationSkeletonFingerprint,
  computeMessagesFingerprint,
  computeSystemFingerprint,
  computeToolsFingerprint,
  getConversationState,
  getNonSystemMessages,
  isMultiTurnBody,
  saveConversationState,
} from "./gemini-web/sessionStore.js";
import {
  DEFAULT_STREAM_TIMEOUT_MS,
  extractAttachmentsFromMessages,
  runGeminiWebChatTurn,
  uploadGeminiAttachments,
} from "./gemini-web/webChannel.js";

// ─── Constants ──────────────────────────────────────────────────────────────

const GEMINI_URL = "https://gemini.google.com/app";
const DEFAULT_MODEL_ID = "gemini-3.8-flash";
const AUXILIARY_ONE_SHOT_PREFIX_RE =
  /^(?:summarize|summarise|translate|extract|classify|write\s+a\s+(?:short\s+)?title|generate\s+a\s+(?:concise\s+)?title|suggest\s+a\s+title|create\s+a\s+title|detect\s+language)\b/i;
const HEALTHCHECK_ONE_SHOT_RE = /^(?:hi|hello|hey|ping|test|ok|yes|no|\d+\s*[+\-*/]\s*\d+)$/i;

function normalizeHistoryCleanupMode(rawMode) {
  const norm = typeof rawMode === "string" ? rawMode.trim().toLowerCase() : "";
  if (norm === "temporary" || norm === "off" || norm === "auto") {
    return norm;
  }
  return "auto";
}

function isLikelyAuxiliaryOneShot(messages = [], body = {}) {
  const nonSystem = getNonSystemMessages(messages);
  if (nonSystem.length !== 1) return false;
  if (nonSystem[0]?.role !== "user") return false;
  if (Array.isArray(body?.tools) && body.tools.length > 0) return false;
  if (extractAttachmentsFromMessages(nonSystem).length > 0) return false;

  const userText = extractMessageText(nonSystem[0]?.content).trim();
  if (!userText) return false;
  if (userText.length <= 20 && HEALTHCHECK_ONE_SHOT_RE.test(userText)) {
    return true;
  }
  if (AUXILIARY_ONE_SHOT_PREFIX_RE.test(userText)) {
    return true;
  }
  return false;
}
const MAX_HANDOFF_ATTACHMENTS = 10;
export const PERIODIC_ANCHOR_INTERVAL = 12;

export { isMissingBrowserExecutable } from "./browserExecutableCheck.js";

const GEMINI_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

// ─── Helpers ────────────────────────────────────────────────────────────────

async function launchGeminiChromium(options) {
  const { chromium } = await loadRuntimeDep("playwright-core");
  const executablePath = resolveSystemChromeExecutable();
  return launchChromiumWithFallback(chromium, {
    ...options,
    ...(executablePath ? { executablePath } : {}),
  });
}

function estimateTextTokenCount(text) {
  const str = String(text || "");
  if (!str) return 0;
  let effectiveChars = 0;
  for (const ch of str) {
    const code = ch.codePointAt(0) || 0;
    // CJK Unified Ideographs / Kana / Hangul (~1 token per character = 4 units)
    if (
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      effectiveChars += 4;
    } else if (
      (code >= 0x00c0 && code <= 0x024f) ||
      (code >= 0x1e00 && code <= 0x1eff)
    ) {
      // Accented Latin / Vietnamese characters tokenize ~25% denser than plain ASCII
      effectiveChars += 1.25;
    } else {
      effectiveChars += 1;
    }
  }
  return Math.max(1, Math.ceil(effectiveChars / 4));
}

/**
 * Estimate token usage for Gemini Web responses without adding the +2000 context buffer
 * (`skipContextBuffer: true`) so 9Router's `saveUsageStats`, Quota Tracker, and Prompt Tester
 * record actual token consumption.
 */
export function estimateGeminiWebTokens(promptText = "", contentText = "", reasoningText = "") {
  const promptStr = String(promptText || "");
  const contentStr = String(contentText || "");
  const reasoningStr = String(reasoningText || "");
  const prompt_tokens = Math.max(1, estimateTextTokenCount(promptStr));
  const reasoning_tokens = reasoningStr ? estimateTextTokenCount(reasoningStr) : 0;
  const text_tokens = contentStr ? estimateTextTokenCount(contentStr) : 0;
  const completion_tokens = text_tokens + reasoning_tokens > 0 ? text_tokens + reasoning_tokens : 0;
  const total_tokens = prompt_tokens + completion_tokens;
  return {
    prompt_tokens,
    completion_tokens,
    total_tokens,
    estimated: true,
    skipContextBuffer: true,
    ...(reasoning_tokens > 0 ? { completion_tokens_details: { reasoning_tokens } } : {}),
  };
}

function formatChatCompletion(
  content,
  model,
  finishReason = "stop",
  reasoningContent = "",
  usage = null
) {
  const message = {
    role: "assistant",
    content: content ?? "",
    ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
  };
  const resolvedUsage = usage || estimateGeminiWebTokens("", content, reasoningContent);
  return {
    id: `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason, logprobs: null }],
    usage: resolvedUsage,
  };
}

function formatStreamChunk(
  content,
  model,
  finishReason = null,
  reasoningContent = null,
  chunkId = null,
  created = null,
  usage = undefined
) {
  const delta = {};
  if (reasoningContent) delta.reasoning_content = reasoningContent;
  if (content) delta.content = content;
  return {
    id: chunkId || `chatcmpl-${Date.now()}`,
    object: "chat.completion.chunk",
    created: created || Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  };
}

function extractMessageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (part) =>
          part &&
          (part.type === "text" || part.type === "input_text") &&
          typeof part.text === "string"
      )
      .map((part) => part.text)
      .join("\n");
  }
  return "";
}

/**
 * Flatten OpenAI-style multi-turn `messages[]` into a structured plain-text prompt
 * for full handoff turns (`conversation = null`) on Gemini Web.
 */
export function buildGeminiPrompt(messages, { taskAnchor = "" } = {}) {
  if (!Array.isArray(messages)) return "";
  const normalizedMessages = messages
    .map((m) => ({
      role: m?.role,
      content: extractMessageText(m?.content),
    }))
    .filter((m) => typeof m.content === "string" && m.content.trim().length > 0);

  const userMessages = normalizedMessages.filter((m) => m.role === "user");
  const lastUser = userMessages[userMessages.length - 1];
  const lastUserContent = lastUser?.content ?? "";
  const lastUserIdx = lastUser ? normalizedMessages.lastIndexOf(lastUser) : -1;

  const priorTurns = normalizedMessages.filter(
    (m, i) => i < lastUserIdx && (m.role === "user" || m.role === "assistant")
  );

  const systemText = normalizedMessages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => m.content)
    .join("\n\n");

  if (priorTurns.length === 0 && !systemText) return lastUserContent;
  if (priorTurns.length === 0) return `System:\n${systemText}\n\n${lastUserContent}`;

  const historyLines = priorTurns.map(
    (m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${m.content}`
  );

  const parts = [];
  if (systemText) parts.push(`System:\n${systemText}`);
  parts.push(
    `Previous conversation:\n<conversation_history>\n${historyLines.join("\n\n")}\n</conversation_history>`
  );
  if (taskAnchor) parts.push(taskAnchor);
  parts.push(`Current user message:\n${lastUserContent}`);
  return parts.join("\n\n");
}

/**
 * Build the structured plain-text prompt when prompt-emulated tool calling is active
 * on a full handoff turn (`conversation = null`).
 */
function buildCompactToolRoster(requestedTools) {
  if (!Array.isArray(requestedTools) || requestedTools.length === 0) return "";
  const entries = [];
  for (const t of requestedTools.slice(0, 20)) {
    const fn = t?.function;
    if (!fn?.name) continue;
    const props = fn?.parameters?.properties || {};
    const required = new Set(Array.isArray(fn?.parameters?.required) ? fn.parameters.required : []);
    const paramNames = Object.keys(props)
      .map((k) => (required.has(k) ? `${k}*` : k))
      .join(", ");
    entries.push(`${fn.name}(${paramNames})`);
  }
  return entries.length > 0 ? `[Active tool roster (* = required): ${entries.join(" | ")}]` : "";
}

function parseToolChoiceDirective(toolChoice) {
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

function buildToolChoiceInstruction(toolChoiceInfo, toolNonce = "") {
  if (!toolChoiceInfo || toolChoiceInfo.mode === "auto" || toolChoiceInfo.mode === "none") {
    return "";
  }
  const nonceClause = toolNonce ? `, "_nonce": "${toolNonce}"` : "";
  if (toolChoiceInfo.mode === "function" && toolChoiceInfo.forcedToolName) {
    return `[Tool requirement: you MUST invoke client tool "${toolChoiceInfo.forcedToolName}" via <tool>{"name": "${toolChoiceInfo.forcedToolName}", "arguments": { ... }${nonceClause}}</tool> in this turn.]`;
  }
  if (toolChoiceInfo.mode === "required") {
    return `[Tool requirement: you MUST invoke at least one client tool via <tool>{"name": "<tool_name>", "arguments": { ... }${nonceClause}}</tool> in this turn; do not answer without calling a tool.]`;
  }
  return "";
}

const LOCAL_TOOL_REFUSAL_RE =
  /(?:(?:don't|do not|cannot|can't|unable to|lack|no)\s+(?:have\s+)?(?:direct\s+)?(?:access|ability|permission)\s+to\s+(?:your\s+|the\s+)?(?:local\s+)?(?:files?|filesystem|disk|workspace|repository|repo|terminal|shell|bash|command)|(?:run|execute)\s+(?:this|the\s+command)\s+(?:manually|yourself|on\s+your\s+(?:own\s+)?machine)|cannot\s+(?:read|edit|write|modify|run)\s+(?:files?|commands?)\s+directly|as an ai[^.\n]{0,80}(?:cannot|can't|unable to)\s+(?:access|read|write|edit|execute))/i;

export function looksLikeLocalToolRefusal(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  return LOCAL_TOOL_REFUSAL_RE.test(text);
}

/**
 * Flatten OpenAI-style multi-turn `messages[]` into a structured plain-text prompt
 * for full handoff turns (`conversation = null`) on Gemini Web.
 */
export function buildGeminiToolPrompt(
  effectiveMessages,
  { toolNonce = "", taskAnchor = "", requestedTools = [], toolChoice = null } = {}
) {
  if (!Array.isArray(effectiveMessages)) return "";
  const toolPrompt = effectiveMessages
    .filter((m) => (m?.role === "system" || m?.role === "developer") && extractMessageText(m?.content))
    .map((m) => extractMessageText(m.content))
    .join("\n\n");
  const toolChoiceInfo = parseToolChoiceDirective(toolChoice);
  const rosterBlock = buildCompactToolRoster(requestedTools);
  const choiceBlock = buildToolChoiceInstruction(toolChoiceInfo, toolNonce);
  const lastUserIdx = effectiveMessages.map((m) => m?.role).lastIndexOf("user");
  let lastTurnIdx = -1;
  for (let i = effectiveMessages.length - 1; i >= 0; i -= 1) {
    const role = effectiveMessages[i]?.role;
    if (role && role !== "system" && role !== "developer") {
      lastTurnIdx = i;
      break;
    }
  }

  // When the latest conversational turn is an assistant tool_call or a `role: "tool"` result
  // (i.e. `lastTurnIdx > lastUserIdx`), keep strict chronological order so the user's initial
  // request stays at the top instead of being re-appended after the tool result.
  if (lastTurnIdx > lastUserIdx) {
    const chronological = [];
    for (const m of effectiveMessages) {
      if (!m || m.role === "system" || m.role === "developer") continue;
      const textContent = extractMessageText(m.content);
      if (textContent && textContent.trim()) {
        if (m.role === "user") chronological.push(`User: ${textContent}`);
        else if (m.role === "assistant") chronological.push(`Assistant: ${textContent}`);
        else if (m.role === "tool") {
          const id = typeof m.tool_call_id === "string" ? m.tool_call_id : "";
          chronological.push(
            id ? `Tool result [${id}]: ${textContent}` : `Tool result: ${textContent}`
          );
        }
      }
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      for (const call of calls) {
        const name = typeof call.function?.name === "string" ? call.function.name : "tool";
        const args =
          typeof call.function?.arguments === "string" ? call.function.arguments : "{}";
        const id = typeof call.id === "string" ? ` [${call.id}]` : "";
        chronological.push(`Assistant requested tool${id}: ${name}(${args})`);
      }
    }

    const parts = [];
    if (toolPrompt) parts.push(toolPrompt);
    if (chronological.length > 0) {
      parts.push(
        `Previous conversation:\n<conversation_history>\n${chronological.join("\n\n")}\n</conversation_history>`
      );
    }
    if (taskAnchor) parts.push(taskAnchor);
    if (rosterBlock) parts.push(rosterBlock);
    if (choiceBlock) parts.push(choiceBlock);
    const nonceReminder = toolNonce
      ? ` If invoking a client tool, emit <tool>{"name": "<tool_name>", "arguments": { ... }, "_nonce": "${toolNonce}"}</tool>.`
      : "";
    parts.push(
      `Continue the task using the tool results above. Do NOT repeat tool calls that already succeeded; perform the next step or give the final answer.${nonceReminder}`
    );
    return parts.join("\n\n");
  }

  const lastUserMsg = lastUserIdx >= 0 ? effectiveMessages[lastUserIdx] : undefined;
  const userText = extractMessageText(lastUserMsg?.content);

  const prior = [];
  for (const [index, m] of effectiveMessages.entries()) {
    if (!m || index === lastUserIdx) continue;
    const textContent = extractMessageText(m.content);
    if (textContent && textContent.trim()) {
      if (m.role === "user") prior.push(`User: ${textContent}`);
      else if (m.role === "assistant") prior.push(`Assistant: ${textContent}`);
      else if (m.role === "tool") {
        const id = typeof m.tool_call_id === "string" ? m.tool_call_id : "";
        prior.push(id ? `Tool result [${id}]: ${textContent}` : `Tool result: ${textContent}`);
      }
    }
    const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
    for (const call of calls) {
      const name = typeof call.function?.name === "string" ? call.function.name : "tool";
      const args = typeof call.function?.arguments === "string" ? call.function.arguments : "{}";
      const id = typeof call.id === "string" ? ` [${call.id}]` : "";
      prior.push(`Assistant requested tool${id}: ${name}(${args})`);
    }
  }

  if (prior.length === 0) {
    return [toolPrompt, rosterBlock, userText, choiceBlock].filter(Boolean).join("\n\n");
  }

  const parts = [];
  if (toolPrompt) parts.push(toolPrompt);
  parts.push(
    `Previous conversation:\n<conversation_history>\n${prior.join("\n\n")}\n</conversation_history>`
  );
  if (taskAnchor) parts.push(taskAnchor);
  if (rosterBlock) parts.push(rosterBlock);
  parts.push(`Current user message:\n${userText}`);
  if (choiceBlock) parts.push(choiceBlock);
  return parts.join("\n\n");
}

/**
 * Build a lightweight Delta-Sync prompt containing ONLY the newly appended messages
 * (`deltaMessages`) when continuing an active server-side `[cid, rid, rcid]` session.
 */
export function buildGeminiDeltaPrompt(
  deltaMessages,
  {
    hasTools = false,
    toolNonce = "",
    requestedTools = [],
    goalAnchor = "",
    toolChoice = null,
  } = {}
) {
  if (!Array.isArray(deltaMessages) || deltaMessages.length === 0) return "";

  const onlySingleUser = deltaMessages.length === 1 && deltaMessages[0]?.role === "user";
  let bodyText = "";

  if (onlySingleUser) {
    bodyText = extractMessageText(deltaMessages[0].content);
  } else {
    const blocks = [];
    for (const m of deltaMessages) {
      if (!m) continue;
      const textContent = extractMessageText(m.content);
      if (m.role === "tool") {
        const id = typeof m.tool_call_id === "string" && m.tool_call_id ? m.tool_call_id : "";
        blocks.push(
          id ? `Tool result [${id}]:\n${textContent}` : `Tool result:\n${textContent}`
        );
      } else if (m.role === "user" && textContent.trim()) {
        blocks.push(`User: ${textContent}`);
      } else if (textContent.trim()) {
        blocks.push(textContent);
      }
    }
    bodyText = blocks.join("\n\n");
  }

  const cleanGoal = typeof goalAnchor === "string" ? goalAnchor.trim() : "";
  const anchorBlock = cleanGoal
    ? `[Session goal anchor: ${cleanGoal} — stay aligned with this objective and do not repeat completed steps.]`
    : "";

  if (!hasTools) {
    if (!bodyText) return anchorBlock;
    return anchorBlock ? `${bodyText}\n\n${anchorBlock}` : bodyText;
  }

  const rosterBlock = buildCompactToolRoster(requestedTools);
  const toolChoiceInfo = parseToolChoiceDirective(toolChoice);
  const choiceBlock = buildToolChoiceInstruction(toolChoiceInfo, toolNonce);
  const toolNamesHint =
    Array.isArray(requestedTools) && requestedTools.length > 0
      ? requestedTools
          .map((t) => t?.function?.name)
          .filter(Boolean)
          .slice(0, 12)
          .join(", ")
      : "";
  const nonceClause = toolNonce ? `, "_nonce": "${toolNonce}"` : "";
  const lastRole = deltaMessages[deltaMessages.length - 1]?.role;

  if (lastRole === "tool") {
    const closing = `Continue the task using the tool results above. Do NOT repeat tool calls that already succeeded; perform the next step or give the final answer. If invoking a client tool, emit <tool>{"name": "<tool_name>", "arguments": { ... }${nonceClause}}</tool>.`;
    return [bodyText, anchorBlock, rosterBlock, choiceBlock, closing].filter(Boolean).join("\n\n");
  }

  if (!bodyText) return "";
  const reminder = `[Client protocol reminder: client tools${toolNamesHint ? ` (${toolNamesHint})` : ""} remain active via <tool>{"name": "<tool_name>", "arguments": { ... }${nonceClause}}</tool>.]`;
  return [bodyText, anchorBlock, rosterBlock, choiceBlock, reminder].filter(Boolean).join("\n\n");
}

function buildDefaultAttachmentPrompt(attachments) {
  const allImages = attachments.every((att) => {
    const mime = String(att?.mimeType || "").toLowerCase();
    const url = String(att?.url || "").toLowerCase();
    return mime.startsWith("image/") || url.startsWith("data:image/");
  });
  const hasVideo = attachments.some((att) => {
    const mime = String(att?.mimeType || "").toLowerCase();
    const url = String(att?.url || "").toLowerCase();
    return mime.startsWith("video/") || url.startsWith("data:video/");
  });
  return allImages
    ? "Describe this image."
    : hasVideo
      ? "Analyze the attached video."
      : "Analyze the attached file(s).";
}

const SSE_KEEPALIVE_INTERVAL_MS = 10_000;

function createSafeSseWriter(controller, encoder) {
  let closed = false;
  let keepaliveTimer = null;

  const stopKeepalive = () => {
    if (keepaliveTimer !== null) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  };

  const enqueue = (text) => {
    if (closed || !text) return false;
    try {
      controller.enqueue(encoder.encode(text));
      return true;
    } catch {
      closed = true;
      stopKeepalive();
      return false;
    }
  };

  const startKeepalive = (intervalMs = SSE_KEEPALIVE_INTERVAL_MS) => {
    stopKeepalive();
    if (closed || !Number.isFinite(intervalMs) || intervalMs <= 0) return;
    keepaliveTimer = setInterval(() => {
      if (closed) {
        stopKeepalive();
        return;
      }
      enqueue(": gemini-keepalive\n\n");
    }, intervalMs);
    keepaliveTimer.unref?.();
  };

  const close = () => {
    stopKeepalive();
    if (closed) return;
    closed = true;
    try {
      controller.close();
    } catch {
      /* controller already closed/errored */
    }
  };

  const markClosed = () => {
    closed = true;
    stopKeepalive();
  };

  return {
    enqueue,
    startKeepalive,
    stopKeepalive,
    close,
    markClosed,
    isClosed: () => closed,
  };
}

function isRecoverableDeltaSessionError(err) {
  if (!err) return false;
  if (
    err.geminiErrorCode === 1050 ||
    err.geminiErrorCode === 1052 ||
    err.geminiErrorCode === 1167 ||
    err.geminiErrorCode === 1016
  ) {
    return true;
  }
  if (err.code === "MODEL_MODE_REFUSED" || err.status === 400 || err.status === 504) return true;
  const msg = String(err.message || "").toLowerCase();
  if (
    msg.includes("1050") ||
    msg.includes("1167") ||
    msg.includes("1016") ||
    msg.includes("inconsistent with the conversation") ||
    msg.includes("couldn't load conversation")
  ) {
    return true;
  }
  if (err.status === 502 && msg.includes("without a response")) return true;
  return false;
}

/**
 * Tool mode: wrap the buffered Gemini response text in the standard OpenAI
 * completion shape, then delegate to the shared `buildToolModeResponse()`.
 */
export async function buildGeminiToolResponse(
  responseText,
  requestedTools,
  stream,
  model,
  cid,
  created,
  promptText = "",
  reasoningText = ""
) {
  const usage = estimateGeminiWebTokens(promptText, responseText, reasoningText);
  const bufferedJson = new Response(
    JSON.stringify(formatChatCompletion(responseText, model, "stop", reasoningText, usage)),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }
  );
  return buildToolModeResponse(bufferedJson, requestedTools, stream, {
    cid,
    created,
    model,
    idSeed: "gwe",
  });
}

// ─── Playwright Helpers (retained for `generateMedia`) ──────────────────────

const GEMINI_APP_ERROR_TEXT =
  /something went wrong|try again later|unusual traffic|verify you are human/i;
const GEMINI_QUOTA_TEXT =
  /used all of your requests|quota will reset|quota exceeded|reached your limit/i;

function watchGeminiQuota(page) {
  let quota = null;
  const onResponse = (res) => {
    if (quota || !/\/BardChatUi\/data\/batchexecute/.test(res.url())) return;
    void res
      .text()
      .then((text) => {
        if (!GEMINI_QUOTA_TEXT.test(text)) return;
        quota =
          'Gemini says this account is out of quota: "You\'ve used all of your requests for this feature" — wait for the reset, or add another account';
      })
      .catch(() => {});
  };
  page.on("response", onResponse);
  return () => quota;
}

async function geminiAppBlocker(page, readQuota = () => null) {
  const composer = await page.locator(".ql-editor, [contenteditable='true']").count();
  if (composer > 0) return null;
  const quota = readQuota();
  if (quota) return quota;
  const text = await page
    .evaluate(() => document.body?.innerText?.slice(0, 2000) ?? "")
    .catch(() => "");
  if (GEMINI_APP_ERROR_TEXT.test(text)) {
    return 'Gemini refused the request ("Something went wrong") — the Google account cannot open Gemini. Sign in again, or enable Gemini Apps Activity for the account';
  }
  const url = page.url();
  const marketing = /chat with gemini/i.test(text) || !/\/app(\/|$|\?)/.test(url);
  if (marketing) {
    for (let i = 0; i < 12; i++) {
      const late = readQuota();
      if (late) return late;
      await page.waitForTimeout(400);
    }
    return "Gemini did not open a chat session — open dashboard/providers/gemini-web, click Login via Browser and sign in to Google again (the account may also need Gemini Apps Activity enabled)";
  }
  return null;
}

async function openGeminiApp(page) {
  const readQuota = watchGeminiQuota(page);
  await page.goto(GEMINI_URL, { waitUntil: "domcontentloaded", timeout: 20000 });
  return readQuota;
}

async function waitForGeminiComposer(page, readQuota = () => null, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const composer = await page.locator(".ql-editor, [contenteditable='true']").count();
    if (composer > 0) {
      return page.waitForSelector(".ql-editor, [contenteditable='true']", { timeout: 5000 });
    }
    const blocker = await geminiAppBlocker(page, readQuota);
    if (blocker) throw new Error(blocker);
    await page.waitForTimeout(400);
  }
  const quota = readQuota();
  if (quota) throw new Error(quota);
  const url = page.url();
  throw new Error(
    `Gemini composer did not appear within ${Math.round(timeout / 1000)}s (final URL: ${url})`
  );
}

function readCredentialString(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : "";
}

function readProviderSpecificString(providerSpecificData, keys) {
  if (
    !providerSpecificData ||
    typeof providerSpecificData !== "object" ||
    Array.isArray(providerSpecificData)
  ) {
    return "";
  }
  for (const key of keys) {
    const value = readCredentialString(providerSpecificData[key]);
    if (value) return value;
  }
  return "";
}

export function resolveGeminiWebCookie(credentials) {
  const directCookie =
    readCredentialString(credentials?.apiKey) || readCredentialString(credentials?.cookie);
  if (directCookie) return normalizeGeminiCookieInput(directCookie);

  const providerSpecificData = credentials?.providerSpecificData;
  const cookie = readProviderSpecificString(providerSpecificData, ["cookie"]);
  if (cookie) return normalizeGeminiCookieInput(cookie);

  const psid = readProviderSpecificString(providerSpecificData, ["__Secure-1PSID"]);
  const psidts = readProviderSpecificString(providerSpecificData, ["__Secure-1PSIDTS"]);
  const sapisid = readProviderSpecificString(providerSpecificData, [
    "SAPISID",
    "__Secure-1PAPISID",
  ]);
  return [
    psid ? normalizeGeminiCookieInput(psid, "__Secure-1PSID") : "",
    psidts ? normalizeGeminiCookieInput(psidts, "__Secure-1PSIDTS") : "",
    sapisid ? normalizeGeminiCookieInput(sapisid, "SAPISID") : "",
  ]
    .filter(Boolean)
    .join("; ");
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

// Masked debug headers so `reqLogger.logTargetRequest` never writes raw cookies,
// SAPISIDHASH, or X-Server-Token to disk/console logs.
const MASKED_LOG_HEADERS = {
  "Content-Type": "application/x-www-form-urlencoded",
  Cookie: "[REDACTED]",
  Authorization: "[REDACTED]",
  "X-Server-Token": "[REDACTED]",
};

// ─── Executor ───────────────────────────────────────────────────────────────

export class GeminiWebExecutor extends BaseExecutor {
  constructor() {
    super("gemini-web", { id: "gemini-web", baseUrl: GEMINI_URL });
  }

  /**
   * testConnection — validates the cookie format without making a network call
   * or launching Playwright.
   */
  async testConnection(credentials) {
    try {
      const cookie = resolveGeminiWebCookie(credentials);
      if (!cookie) return false;
      const cookieMap = parseGeminiCookieMap(cookie);
      return cookieMap.size > 0;
    } catch {
      return false;
    }
  }

  /**
   * parseError — converts `Retry-After` header (e.g. 90s for BardErrorInfo 1095 burst limit)
   * into `resetsAtMs` so `parseUpstreamError` and `markAccountUnavailable` lock the account
   * for the full cooldown duration instead of the 1s default backoff.
   */
  parseError(response, bodyText) {
    let message = "";
    if (typeof bodyText === "string" && bodyText.trim()) {
      try {
        const parsed = JSON.parse(bodyText);
        message =
          parsed?.error?.message ||
          parsed?.message ||
          (typeof parsed?.error === "string" ? parsed.error : "") ||
          bodyText;
      } catch {
        message = bodyText;
      }
    }
    const retryAfterRaw =
      response?.headers?.get?.("Retry-After") ??
      response?.headers?.get?.("retry-after") ??
      null;
    const retryAfterSec = retryAfterRaw !== null ? Number(retryAfterRaw) : Number.NaN;
    const resetsAtMs =
      Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Date.now() + retryAfterSec * 1000
        : undefined;

    return {
      status: response?.status || 502,
      message: typeof message === "string" ? message : JSON.stringify(message),
      ...(resetsAtMs ? { resetsAtMs } : {}),
    };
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
    providerOverrides = null,
  }) {
    const requestBody = body || {};
    const rawRequestedModelId =
      String(model || requestBody.model || DEFAULT_MODEL_ID)
        .replace(/^gemini-web\//i, "")
        .replace(/^gweb\//i, "")
        .trim() || DEFAULT_MODEL_ID;
    const parenThinkingMatch = /\(([^()]+)\)\s*$/.exec(rawRequestedModelId);
    const parenThinkingLevel = parenThinkingMatch ? parenThinkingMatch[1].trim() : null;
    const requestedModelId =
      rawRequestedModelId.replace(/\([^()]+\)\s*$/, "").trim() || DEFAULT_MODEL_ID;

    const cookie = resolveGeminiWebCookie(credentials);
    const cookieMap = parseGeminiCookieMap(cookie);
    if (!cookie || cookieMap.size === 0) {
      return {
        response: errorResponse(401, "Missing Gemini cookies"),
        url: PROCESS_SESSION_URL,
        headers: MASKED_LOG_HEADERS,
        transformedBody: { model: requestedModelId },
      };
    }

    if (requestBody.tools != null && !Array.isArray(requestBody.tools)) {
      return {
        response: errorResponse(400, "Invalid tools parameter: expected an array"),
        url: PROCESS_SESSION_URL,
        headers: MASKED_LOG_HEADERS,
        transformedBody: { model: requestedModelId },
      };
    }

    // Support legacy `functions` array by normalizing into `tools`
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
        (extractMessageText(m.content).trim().length > 0 ||
          extractAttachmentsFromMessages([m]).length > 0)
    );

    if (!hasUserMessage) {
      return {
        response: errorResponse(400, "No user message found"),
        url: PROCESS_SESSION_URL,
        headers: MASKED_LOG_HEADERS,
        transformedBody: { model: requestedModelId },
      };
    }

    const connectionId = credentials?.connectionId || null;
    const authUser = credentials?.providerSpecificData?.authUser ?? null;

    // Resolve explicit session key without ever falling back to `deriveSessionId(connectionId)`
    // (which is shared account-wide when called via `chatCore.js`).
    const sessionKey =
      explicitSessionId !== undefined
        ? explicitSessionId || requestBody.session_id || requestBody.conversation_id || null
        : providerSessionId || requestBody.session_id || requestBody.conversation_id || null;
    const hasExplicitSessionKey = Boolean(sessionKey);

    const onCookieRotated = connectionId
      ? async (updatedCookieHeader) => {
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
        }
      : null;

    const profileName =
      credentials?.providerSpecificData?.profile ||
      (credentials?.providerSpecificData?.authMethod === "web-login" ? "default" : null);
    const onProfileCookieRefresh = profileName
      ? async () => {
          try {
            const { refreshWebLoginProfileCookies } = await import("../services/webLogin.js");
            return await refreshWebLoginProfileCookies("gemini-web", profileName);
          } catch {
            return null;
          }
        }
      : null;

    const state = await ensureAccountReady({
      connectionId,
      cookieStr: cookie,
      proxyOptions,
      authUser,
      onCookieRotated,
      onProfileCookieRefresh,
      signal,
    });
    const endTurn = beginAccountTurn(state);
    let streamOwnedTurn = false;
    const turnAbortController = new AbortController();
    const onParentSignalAbort = () => turnAbortController.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) turnAbortController.abort(signal.reason);
      else signal.addEventListener("abort", onParentSignalAbort, { once: true });
    }
    const turnSignal = turnAbortController.signal;

    try {
      if (turnSignal.aborted) {
        throw turnSignal.reason instanceof Error
          ? turnSignal.reason
          : new DOMException("Request aborted", "AbortError");
      }

      const [, suffixLevel] = splitPublicModel(requestedModelId);
      let resolvedModel = resolveAccountModel(requestedModelId, state.accountModels);
      let expandedThinking = false;
      if (!(resolvedModel in (state.accountModels || {}))) {
        const legacy = resolveLegacyModel(resolvedModel);
        resolvedModel = resolveAccountModel(legacy.model, state.accountModels);
        expandedThinking = legacy.expandedThinking;
      }

      // Resolve thinking level from explicit `thinking_level`, `reasoning_effort`,
      // `reasoning.effort`, `generationConfig.thinkingConfig.thinkingLevel`,
      // `thinkingConfig.thinkingLevel`, or the model suffix (`-low`/`-medium`/`-high`).
      // Treat `"auto"` cleanly as no explicit override instead of rejecting with HTTP 400.
      let budgetOrTypeThinking = null;
      const tb = requestBody.thinking;
      if (tb && typeof tb === "object") {
        if (Number.isFinite(tb.budget_tokens)) {
          budgetOrTypeThinking =
            tb.budget_tokens <= 2048 ? "Low" : tb.budget_tokens <= 12288 ? "Medium" : "High";
        } else if (tb.type === "enabled") {
          budgetOrTypeThinking = "High";
        } else if (tb.type === "disabled") {
          budgetOrTypeThinking = "Low";
        }
      }

      const rawThinkingInput =
        requestBody.thinking_level ??
        requestBody.reasoning_effort ??
        (typeof requestBody.reasoning === "object" ? requestBody.reasoning?.effort : null) ??
        requestBody.output_config?.effort ??
        requestBody.generationConfig?.thinkingConfig?.thinkingLevel ??
        requestBody.thinkingConfig?.thinkingLevel ??
        budgetOrTypeThinking ??
        parenThinkingLevel ??
        null;

      const normalizedThinkingInput =
        typeof rawThinkingInput === "string" &&
        (rawThinkingInput.trim() === "" || rawThinkingInput.trim().toLowerCase() === "auto")
          ? null
          : rawThinkingInput;

      const rawThinkingLevel =
        normalizedThinkingInput ??
        (suffixLevel ? suffixLevel.charAt(0).toUpperCase() + suffixLevel.slice(1) : null);

      let thinkingLevelId = resolveThinkingLevelId(
        requestedModelId,
        rawThinkingLevel,
        state.accountModels
      );
      if (thinkingLevelId === null && suffixLevel && typeof rawThinkingLevel === "string") {
        const lowerInput = rawThinkingLevel.trim().toLowerCase();
        if (lowerInput in THINKING_LEVEL_ALIASES) {
          // OpenCode's background title/compaction agents send generic `reasoning_effort: "low"`
          // even against a suffix-pinned `-medium`/`-high` model. Clamp to the pinned suffix level.
          thinkingLevelId = resolveThinkingLevelId(
            requestedModelId,
            suffixLevel.charAt(0).toUpperCase() + suffixLevel.slice(1),
            state.accountModels
          );
        }
      }
      if (thinkingLevelId === null) {
        if (rawThinkingLevel !== null && rawThinkingLevel !== undefined) {
          const selectable = getThinkingLevelsForModel(requestedModelId, state.accountModels)
            .map((item) => item.label)
            .join(", ");
          const badLevelErr = new Error(
            `Unknown thinking level '${rawThinkingLevel}'; expected one of ${selectable}`
          );
          badLevelErr.status = 400;
          throw badLevelErr;
        }
        thinkingLevelId = expandedThinking
          ? DEFAULT_THINKING_LEVEL_IDS.High
          : DEFAULT_THINKING_LEVEL_IDS[DEFAULT_THINKING_LEVEL];
      }

      const clientModelId = resolveClientModelId(resolvedModel, state.accountModels);
      const selectableLevels = getThinkingLevelsForModel(requestedModelId, state.accountModels);
      const thinkingLevelLabel =
        selectableLevels.find((item) => item.id === thinkingLevelId)?.label ||
        THINKING_LEVELS.find((item) => item.id === thinkingLevelId)?.label ||
        DEFAULT_THINKING_LEVEL;

      validateModelAccess(resolvedModel, {
        accountStatus: state.accountStatus,
        accountModels: state.accountModels,
        allowModelFallback: Boolean(requestBody.allow_model_fallback),
        publicLabel: requestedModelId,
      });

      const nonSystemMessages = getNonSystemMessages(messages);
      const systemHash = computeSystemFingerprint(messages);
      const toolChoiceInfo = parseToolChoiceDirective(normalizedBody.tool_choice);
      const rawHasRequestedTools =
        Array.isArray(normalizedBody.tools) && normalizedBody.tools.length > 0;
      const hasRequestedTools = rawHasRequestedTools && toolChoiceInfo.mode !== "none";
      const effectiveToolsBody = hasRequestedTools
        ? normalizedBody
        : { ...normalizedBody, tools: undefined };
      const toolsHash = computeToolsFingerprint(hasRequestedTools ? normalizedBody.tools : null);
      const multiTurn = isMultiTurnBody(requestBody);

      const historyCleanupMode = normalizeHistoryCleanupMode(
        requestBody.history_cleanup ??
          credentials?.providerSpecificData?.historyCleanup ??
          providerOverrides?.historyCleanup
      );
      if (historyCleanupMode !== "off") {
        ensureCleanupSweeperStarted();
      }
      const explicitEphemeralHeader =
        String(
          credentials?.rawHeaders?.["x-9router-ephemeral"] ??
            credentials?.providerSpecificData?.ephemeralHeader ??
            ""
        ).trim() === "1";
      const explicitTemporaryRequested =
        requestBody.temporary === true ||
        credentials?.providerSpecificData?.temporaryRequested === true;
      const hasExplicitConversationObj = Boolean(requestBody.conversation);
      const wantsTemporaryFlag =
        !hasExplicitConversationObj &&
        (explicitTemporaryRequested ||
          historyCleanupMode === "temporary" ||
          (historyCleanupMode === "auto" &&
            !hasExplicitSessionKey &&
            isLikelyAuxiliaryOneShot(messages, normalizedBody)));
      const isEphemeralTurn =
        !hasExplicitConversationObj && (explicitEphemeralHeader || wantsTemporaryFlag);
      const explicitEphemeralFlag = explicitEphemeralHeader || explicitTemporaryRequested;

      const refreshMetadataFn = async () => {
        invalidateAccountMetadata(connectionId, cookie);
        try {
          await fetchAccountMetadata(state, { proxyOptions, authUser, signal });
        } catch (metaErr) {
          if (metaErr?.status === 401 && typeof onProfileCookieRefresh === "function") {
            const refreshed = await onProfileCookieRefresh().catch(() => null);
            if (refreshed) {
              const nextMap = parseGeminiCookieMap(refreshed);
              if (nextMap.get("__Secure-1PSID")) {
                state.cookieMap = nextMap;
                if (typeof onCookieRotated === "function") {
                  await onCookieRotated(serializeCookieMap(state.cookieMap)).catch(() => {});
                }
                await fetchAccountMetadata(state, { proxyOptions, authUser, signal });
                return;
              }
            }
          }
          throw metaErr;
        }
      };

      const prepareTurnExecution = async (forceFull = false) => {
        const explicitConv =
          !forceFull && !isEphemeralTurn ? requestBody.conversation || null : null;
        const storedConversation =
          !forceFull && !isEphemeralTurn && !explicitConv
            ? getConversationState(sessionKey, connectionId, requestedModelId, requestBody)
            : null;
        const deltaCooldownActive = !forceFull && !explicitConv && isDeltaCooldownActive(state);
        if (deltaCooldownActive && storedConversation) {
          log?.debug?.(
            "GEMINI-WEB",
            "Skipping delta (account delta cooldown active)"
          );
        }
        const savedConversation =
          !forceFull && !isEphemeralTurn
            ? explicitConv || (deltaCooldownActive ? null : storedConversation)
            : null;

        let sessionMode = "full";
        let activeConversation = null;
        let prompt = "";
        let turnAttachments = [];
        let hasTools = false;
        let requestedTools = normalizedBody.tools;
        let activeToolNonce = "";

        if (!forceFull && (explicitConv || (savedConversation && hasExplicitSessionKey && !multiTurn))) {
          sessionMode = "stateful";
          activeConversation = savedConversation;
          if (hasRequestedTools && savedConversation?.toolNonce) {
            setToolNonce(normalizedBody.tools, savedConversation.toolNonce);
          }
          if (
            !explicitConv &&
            savedConversation?.systemHash === systemHash &&
            savedConversation?.toolsHash === toolsHash &&
            nonSystemMessages.length > 0
          ) {
            hasTools = hasRequestedTools;
            activeToolNonce = hasTools ? getToolNonce(requestedTools) : "";
            turnAttachments = extractAttachmentsFromMessages(nonSystemMessages);
            let baseUserMsg = nonSystemMessages;
            if (!extractMessageText(nonSystemMessages[0]?.content) && turnAttachments.length > 0) {
              baseUserMsg = [
                {
                  ...nonSystemMessages[0],
                  content: buildDefaultAttachmentPrompt(turnAttachments),
                },
              ];
            }
            prompt = buildGeminiDeltaPrompt(baseUserMsg, {
              hasTools,
              toolNonce: activeToolNonce,
              requestedTools,
              toolChoice: normalizedBody.tool_choice,
            });
          } else {
            const prepared = prepareToolMessages(effectiveToolsBody, messages);
            hasTools = prepared.hasTools;
            requestedTools = prepared.requestedTools;
            activeToolNonce = hasTools ? getToolNonce(requestedTools) : "";
            turnAttachments = extractAttachmentsFromMessages(nonSystemMessages);
            prompt = hasTools
              ? buildGeminiToolPrompt(prepared.effectiveMessages, {
                  toolNonce: activeToolNonce,
                  requestedTools,
                  toolChoice: normalizedBody.tool_choice,
                })
              : buildGeminiPrompt(messages);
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
              turnAttachments = extractAttachmentsFromMessages(deltaMessages);

              const nextTurnIndex = (savedConversation.turnIndex || 0) + 1;
              const goalAnchor =
                nextTurnIndex > 0 && nextTurnIndex % PERIODIC_ANCHOR_INTERVAL === 0
                  ? extractSessionGoalSummary(messages, 160)
                  : "";

              let effectiveDelta = deltaMessages;
              const rawDeltaText = deltaMessages
                .map((m) => extractMessageText(m?.content))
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
              prompt = buildGeminiDeltaPrompt(effectiveDelta, {
                hasTools,
                toolNonce: activeToolNonce,
                requestedTools,
                goalAnchor,
                toolChoice: normalizedBody.tool_choice,
              });
            }
          }
        }

        if (sessionMode === "full") {
          activeConversation = null;
          if (forceFull && hasRequestedTools) {
            setToolNonce(normalizedBody.tools, Math.random().toString(36).slice(2, 10));
          }
          const handoffMessages = multiTurn ? compactHandoffMessages(messages).messages : messages;
          const taskAnchor = multiTurn ? buildActiveTaskAnchor(messages) : "";
          const prepared = prepareToolMessages(effectiveToolsBody, handoffMessages);
          hasTools = prepared.hasTools;
          requestedTools = prepared.requestedTools;
          activeToolNonce = hasTools ? getToolNonce(requestedTools) : "";
          turnAttachments = extractAttachmentsFromMessages(messages).slice(
            -MAX_HANDOFF_ATTACHMENTS
          );
          if (hasTools) {
            prompt = buildGeminiToolPrompt(prepared.effectiveMessages, {
              toolNonce: activeToolNonce,
              taskAnchor,
              requestedTools,
              toolChoice: normalizedBody.tool_choice,
            });
          } else if (
            toolChoiceInfo.mode === "none" &&
            handoffMessages.some(
              (m) => m?.role === "tool" || (Array.isArray(m?.tool_calls) && m.tool_calls.length > 0)
            )
          ) {
            prompt = `${buildGeminiToolPrompt(handoffMessages, {
              taskAnchor,
            })}\n\n[Tool calling is disabled for this turn (tool_choice=none). Answer directly in plain text without emitting any <tool> blocks.]`;
          } else {
            prompt = buildGeminiPrompt(handoffMessages, { taskAnchor });
          }
        }

        if (!prompt && turnAttachments.length > 0) {
          prompt = buildDefaultAttachmentPrompt(turnAttachments);
        }

        const uploads =
          turnAttachments.length > 0
            ? await uploadGeminiAttachments(turnAttachments, {
                pushId: state.pushId,
                cookieHeader: serializeCookieMap(state.cookieMap),
                proxyOptions,
                signal,
              })
            : null;

        const turnGenerator = runGeminiWebChatTurn({
          state,
          refreshMetadataFn,
          prompt,
          model: resolvedModel,
          conversation: activeConversation,
          temporary: wantsTemporaryFlag,
          language: requestBody.language || "en",
          uploads,
          thinkingLevelId,
          expandedThinking,
          authUser,
          proxyOptions,
          signal: turnSignal,
          softRetries: requestBody.soft_retries ?? 1,
          maxAuthRetries: requestBody.max_retries ?? 1,
          turnSettleMs: requestBody._turnSettleMs,
          handshakeDelayMs: requestBody._handshakeDelayMs,
          pollConnectTimeoutMs: requestBody._pollConnectTimeoutMs,
          firstResponseTimeoutMs:
            requestBody._firstResponseTimeoutMs !== undefined
              ? requestBody._firstResponseTimeoutMs
              : sessionMode === "delta" || sessionMode === "stateful"
                ? thinkingLevelId === 2 || expandedThinking
                  ? 30000
                  : 15000
                : thinkingLevelId === 2 || expandedThinking
                  ? 45000
                  : 25000,
          thoughtIdleTimeoutMs: requestBody._thoughtIdleTimeoutMs,
          streamTimeoutMs: requestBody._streamTimeoutMs,
          quietAfterContentMs: requestBody._quietAfterContentMs,
          maxPollReconnects: requestBody._maxPollReconnects,
          rpcStepTimeoutMs: requestBody._rpcStepTimeoutMs,
        });

        return {
          sessionMode,
          activeConversation,
          previousCid: storedConversation?.cid || null,
          prompt,
          attachments: turnAttachments,
          hasTools,
          requestedTools,
          activeToolNonce,
          turnGenerator,
        };
      };

      let plan = await prepareTurnExecution(false);
      let iterator = plan.turnGenerator[Symbol.asyncIterator]();
      let firstStep;
      const allowPreContentRetry = requestBody._preContentRetries !== 0;

      const retryPrepare = async (forceFull) => {
        if (typeof iterator.return === "function") {
          await iterator.return().catch(() => {});
        }
        plan = await prepareTurnExecution(forceFull);
        iterator = plan.turnGenerator[Symbol.asyncIterator]();
        return iterator.next();
      };

      try {
        firstStep = await iterator.next();
      } catch (turnErr) {
        if (
          plan.sessionMode === "delta" &&
          isRecoverableDeltaSessionError(turnErr) &&
          !turnSignal.aborted
        ) {
          if (turnErr?.status === 504) {
            recordDeltaTimeout(state);
          }
          clearConnectionConversationState(sessionKey, connectionId, requestBody);
          firstStep = await retryPrepare(true);
        } else if (
          plan.sessionMode === "full" &&
          allowPreContentRetry &&
          !turnSignal.aborted &&
          (turnErr?.status === 504 ||
            (turnErr?.status === 502 && /without a response/i.test(String(turnErr?.message || ""))))
        ) {
          firstStep = await retryPrepare(true);
        } else {
          throw turnErr;
        }
      }

      const {
        sessionMode,
        activeConversation,
        previousCid,
        prompt,
        attachments: activeAttachments,
        hasTools,
        requestedTools,
        activeToolNonce,
      } = plan;

      let shouldCleanupAfterTurn = false;

      const sanitizeGeminiHeader = (val) =>
        String(val || "")
          .replace(/[\r\n]+/g, " ")
          .trim()
          .slice(0, 120);

      const buildGeminiDiagnosticHeaders = (
        answeredModelName = null,
        cidVal = null,
        ephemeralHeaderVal = null
      ) => {
        const hdrs = {
          "x-9router-gemini-model-id": sanitizeGeminiHeader(clientModelId),
          "x-9router-gemini-thinking-level": sanitizeGeminiHeader(thinkingLevelLabel),
          "x-9router-gemini-session-mode": sanitizeGeminiHeader(sessionMode),
        };
        const resolvedEphemeral =
          ephemeralHeaderVal ||
          (shouldCleanupAfterTurn || (isEphemeralTurn && !wantsTemporaryFlag)
            ? "cleanup"
            : isEphemeralTurn
              ? "temporary"
              : null);
        if (resolvedEphemeral) {
          hdrs["x-9router-gemini-ephemeral"] = sanitizeGeminiHeader(resolvedEphemeral);
        }
        const cleanAnswered = sanitizeGeminiHeader(answeredModelName);
        if (cleanAnswered) {
          hdrs["x-9router-gemini-answered-model"] = cleanAnswered;
        }
        const cleanCid = sanitizeGeminiHeader(cidVal || activeConversation?.cid).slice(0, 20);
        if (cleanCid) {
          hdrs["x-9router-gemini-cid"] = cleanCid;
        }
        return hdrs;
      };

      const safeTransformedBody = {
        model: requestedModelId,
        resolvedModel,
        clientModelId,
        thinkingLevelId,
        thinkingLevelLabel,
        sessionMode,
        ephemeral: isEphemeralTurn,
        hasConversation: Boolean(activeConversation),
        imageCount: activeAttachments.length,
        attachmentCount: activeAttachments.length,
        hasTools,
      };

      const invalidatedCids = new Set();
      const invalidateCorruptSessionCid = (cidToClean, reason) => {
        clearConnectionConversationState(sessionKey, connectionId, requestBody);
        if (
          cidToClean &&
          (historyCleanupMode !== "off" || explicitEphemeralFlag) &&
          !invalidatedCids.has(cidToClean)
        ) {
          invalidatedCids.add(cidToClean);
          scheduleImmediateCidCleanup({
            cid: cidToClean,
            connectionId,
            authUser,
            reason,
            proxyOptions,
          }).catch(() => {});
        }
      };

      const persistIds = (ids, eventShouldCleanup = false) => {
        if (!ids?.cid) return;
        const needsCleanup = Boolean(
          isEphemeralTurn || eventShouldCleanup || shouldCleanupAfterTurn
        );
        if (needsCleanup) {
          if (eventShouldCleanup || shouldCleanupAfterTurn) {
            shouldCleanupAfterTurn = true;
          }
          if (ids?.cid && (historyCleanupMode !== "off" || explicitEphemeralFlag)) {
            scheduleImmediateCidCleanup({
              cid: ids.cid,
              connectionId,
              authUser,
              reason: shouldCleanupAfterTurn ? "ephemeral_fallback" : "ephemeral",
              proxyOptions,
            }).catch(() => {});
          }
          return;
        }
        saveConversationState(sessionKey, {
          connectionId,
          cid: ids.cid,
          rid: ids.rid || "",
          rcid: ids.rcid || "",
          model: requestedModelId,
          turnIndex: (activeConversation?.turnIndex || 0) + 1,
          isExplicitSession: hasExplicitSessionKey,
          authUser,
          sentNonSystemCount: nonSystemMessages.length,
          sentNonSystemHash: computeMessagesFingerprint(nonSystemMessages),
          sentSkeletonHash: computeConversationSkeletonFingerprint(nonSystemMessages),
          systemHash,
          toolsHash,
          toolNonce: activeToolNonce || null,
          answeredModelId: ids.answered_model_id || null,
          answeredModelName: ids.answered_model_name || null,
          fallbackBody: requestBody,
        });
        if (historyCleanupMode !== "off" && previousCid && previousCid !== ids.cid) {
          runCleanupPass({
            limit: 3,
            fallbackProxyOptions: proxyOptions,
            historyCleanupMode,
          }).catch(() => {});
        }
      };

      // Tool emulation mode buffers the full reply and parses `<tool>{...}</tool>` blocks.
      const keepaliveIntervalMs =
        Number.isFinite(requestBody._keepaliveIntervalMs)
          ? requestBody._keepaliveIntervalMs
          : SSE_KEEPALIVE_INTERVAL_MS;

      if (hasTools) {
        const earlyAnsweredModel =
          firstStep?.value?.answeredModelName ||
          firstStep?.value?.ids?.answered_model_name ||
          null;
        const earlyCid =
          firstStep?.value?.cid ||
          firstStep?.value?.ids?.cid ||
          activeConversation?.cid ||
          null;
        const earlyEphemeral =
          firstStep?.value?.shouldCleanupCid || (isEphemeralTurn && !wantsTemporaryFlag)
            ? "cleanup"
            : isEphemeralTurn
              ? "temporary"
              : null;

        const runToolTurnAndRepair = async () => {
          let fullText = "";
          let fullReasoning = "";
          let answeredModelName = earlyAnsweredModel;
          let finalCid = earlyCid;
          let finalIds = null;
          let turnSafetyBlocked = false;
          const consumeToolEvent = (event) => {
            if (!event) return;
            if (event.shouldCleanupCid) {
              shouldCleanupAfterTurn = true;
            }
            if (event.answeredModelName && !answeredModelName) {
              answeredModelName = event.answeredModelName;
            }
            if (event.cid && !finalCid) {
              finalCid = event.cid;
            }
            if (event.type === "safety_blocked") {
              turnSafetyBlocked = true;
            } else if (event.type === "reasoning" && event.delta) {
              fullReasoning += event.delta;
            } else if (event.type === "text" && event.delta) {
              fullText += event.delta;
              if (!turnSafetyBlocked && extractGeminiSafetyBlockNotice(fullText).matched) {
                turnSafetyBlocked = true;
              }
            } else if (event.type === "ids") {
              finalIds = event.ids;
              if (event.ids?.answered_model_name) {
                answeredModelName = event.ids.answered_model_name;
              }
              if (event.ids?.cid) {
                finalCid = event.ids.cid;
              }
              if (!turnSafetyBlocked) {
                persistIds(event.ids, event.shouldCleanupCid);
              }
            }
          };

          try {
            if (!firstStep.done) {
              consumeToolEvent(firstStep.value);
              while (true) {
                const next = await iterator.next();
                if (next.done) break;
                consumeToolEvent(next.value);
              }
            }
            if (plan.sessionMode === "delta" && (fullText || finalIds)) {
              recordDeltaSuccess(state);
            }
          } finally {
            if (typeof iterator.return === "function") {
              await iterator.return().catch(() => {});
            }
          }

          if (!turnSafetyBlocked && extractGeminiSafetyBlockNotice(fullText).matched) {
            turnSafetyBlocked = true;
          }

          // 1x Auto-Repair when tool calls are malformed/partial, fail required schema fields,
          // violate forced `tool_choice`, or falsely refuse client tool availability.
          // Skip repair if Gemini's safety filter blocked the turn mid-response.
          let toolRepaired = false;
          const inspection = inspectToolCallExtraction(fullText, requestedTools);
          const extractedCalls = Array.isArray(inspection.parsed?.toolCalls)
            ? inspection.parsed.toolCalls
            : [];
          const hasExtractedCalls = extractedCalls.length > 0;
          const forcedMissing =
            (toolChoiceInfo.mode === "required" && !hasExtractedCalls) ||
            (toolChoiceInfo.mode === "function" &&
              (!hasExtractedCalls ||
                !extractedCalls.some((tc) => tc?.function?.name === toolChoiceInfo.forcedToolName)));

          let repairReason = null;
          if (hasMalformedToolBlock(fullText, requestedTools) || inspection.hasRemainingRawToolMarkup) {
            repairReason = "malformed_or_partial";
          } else if (inspection.schemaErrors.length > 0) {
            repairReason = "schema_invalid";
          } else if (forcedMissing) {
            repairReason = "tool_choice_missed";
          } else if (!hasExtractedCalls && looksLikeLocalToolRefusal(fullText)) {
            repairReason = "capability_refusal";
          }

          const repairConversation =
            finalIds?.cid && finalIds?.rid && finalIds?.rcid
              ? finalIds
              : finalCid && activeConversation?.cid === finalCid && activeConversation?.rid
                ? activeConversation
                : null;
          const useOneShotFullRepair = isDeltaCooldownActive(state) || !repairConversation;

          if (
            requestBody.tool_repair !== false &&
            !turnSafetyBlocked &&
            repairReason &&
            (repairConversation || useOneShotFullRepair) &&
            !turnSignal.aborted
          ) {
            let usedDeltaRepair = false;
            try {
              const nonceClause = activeToolNonce ? `, "_nonce": "${activeToolNonce}"` : "";
              const rosterHint = buildCompactToolRoster(requestedTools);
              let repairInstruction = `Your previous <tool> block had invalid or truncated JSON and could not be parsed. Re-emit ONLY the valid <tool>{"name": "<tool_name>", "arguments": { ... }${nonceClause}}</tool> block(s) with valid JSON syntax (no markdown fences, no extra } before "_nonce", and no escaped tags).`;
              if (repairReason === "schema_invalid") {
                const errSummary = inspection.schemaErrors
                  .map((e) => `${e.name || "tool"}: ${e.error}`)
                  .join("; ");
                repairInstruction = `Your previous <tool> call(s) missed required parameter(s) (${errSummary}). ${rosterHint}\nRe-emit ONLY complete valid <tool>{"name": "<tool_name>", "arguments": { ... }${nonceClause}}</tool> block(s) with every required field included.`;
              } else if (repairReason === "tool_choice_missed") {
                const reqTarget = toolChoiceInfo.forcedToolName
                  ? `tool "${toolChoiceInfo.forcedToolName}"`
                  : "at least one available client tool";
                repairInstruction = `tool_choice requires invoking ${reqTarget} in this turn. ${rosterHint}\nRespond with ONLY valid <tool>{"name": "<tool_name>", "arguments": { ... }${nonceClause}}</tool> block(s) and nothing else.`;
              } else if (repairReason === "capability_refusal") {
                repairInstruction = `Do NOT claim you lack access to local files or commands: the client machine executes your <tool> calls automatically. ${rosterHint}\nEmit ONLY valid <tool>{"name": "<tool_name>", "arguments": { ... }${nonceClause}}</tool> block(s) right now to continue the user's task.`;
              }

              const repairPrompt = useOneShotFullRepair
                ? [
                    fullText
                      ? `Previous malformed output:\n${fullText.slice(0, 4000)}`
                      : "",
                    repairInstruction,
                  ]
                    .filter(Boolean)
                    .join("\n\n")
                : repairInstruction;
              usedDeltaRepair = !useOneShotFullRepair;

              const repairStream = runGeminiWebChatTurn({
                state,
                refreshMetadataFn,
                prompt: repairPrompt,
                model: resolvedModel,
                conversation: useOneShotFullRepair ? null : repairConversation,
                temporary: false,
                language: requestBody.language || "en",
                uploads: null,
                thinkingLevelId,
                expandedThinking,
                authUser,
                proxyOptions,
                signal: turnSignal,
                softRetries: 0,
                maxAuthRetries: 0,
                turnSettleMs: requestBody._turnSettleMs,
                handshakeDelayMs: requestBody._handshakeDelayMs,
                pollConnectTimeoutMs: requestBody._pollConnectTimeoutMs,
                firstResponseTimeoutMs:
                  requestBody._firstResponseTimeoutMs !== undefined
                    ? requestBody._firstResponseTimeoutMs
                    : thinkingLevelId === 2 || expandedThinking
                      ? 25000
                      : 15000,
                streamTimeoutMs:
                  requestBody._streamTimeoutMs !== undefined
                    ? requestBody._streamTimeoutMs
                    : Math.min(DEFAULT_STREAM_TIMEOUT_MS, 60000),
                quietAfterContentMs: requestBody._quietAfterContentMs,
                maxPollReconnects: requestBody._maxPollReconnects,
                rpcStepTimeoutMs: requestBody._rpcStepTimeoutMs,
              });

              let repairedText = "";
              let repairedReasoning = "";
              let repairedIds = null;
              let repairedAnsweredModel = null;
              for await (const repEvent of repairStream) {
                if (!repEvent) continue;
                if (repEvent.answeredModelName && !repairedAnsweredModel) {
                  repairedAnsweredModel = repEvent.answeredModelName;
                }
                if (repEvent.type === "reasoning" && repEvent.delta) {
                  repairedReasoning += repEvent.delta;
                } else if (repEvent.type === "text" && repEvent.delta) {
                  repairedText += repEvent.delta;
                } else if (repEvent.type === "ids") {
                  repairedIds = repEvent.ids;
                  if (repEvent.ids?.answered_model_name) {
                    repairedAnsweredModel = repEvent.ids.answered_model_name;
                  }
                }
              }

              if (usedDeltaRepair && (repairedText || repairedIds)) {
                recordDeltaSuccess(state);
              }

              const repInspect = inspectToolCallExtraction(repairedText, requestedTools);
              const repCalls = Array.isArray(repInspect.parsed?.toolCalls)
                ? repInspect.parsed.toolCalls
                : [];
              const repMatchesForced =
                toolChoiceInfo.mode !== "function" ||
                repCalls.some((tc) => tc?.function?.name === toolChoiceInfo.forcedToolName);
              const prevScore =
                extractedCalls.length -
                (inspection.hasRemainingRawToolMarkup ? 2 : 0) -
                inspection.schemaErrors.length;
              const repScore =
                repCalls.length -
                (repInspect.hasRemainingRawToolMarkup ? 2 : 0) -
                repInspect.schemaErrors.length;
              const shouldAcceptRepair =
                repCalls.length > 0 &&
                repMatchesForced &&
                ((!repInspect.hasRemainingRawToolMarkup && repInspect.schemaErrors.length === 0) ||
                  repScore > prevScore);

              if (shouldAcceptRepair) {
                fullText = repairedText;
                if (repairedReasoning) {
                  fullReasoning = fullReasoning
                    ? `${fullReasoning}\n\n${repairedReasoning}`
                    : repairedReasoning;
                }
                if (repairedAnsweredModel) {
                  answeredModelName = repairedAnsweredModel;
                }
                if (repairedIds?.cid) {
                  if (useOneShotFullRepair) {
                    if (historyCleanupMode !== "off" || explicitEphemeralFlag) {
                      scheduleImmediateCidCleanup({
                        cid: repairedIds.cid,
                        connectionId,
                        authUser,
                        reason: "repair_oneshot",
                        proxyOptions,
                      }).catch(() => {});
                    }
                  } else {
                    finalCid = repairedIds.cid;
                    persistIds(repairedIds);
                  }
                }
                toolRepaired = true;
              } else if (useOneShotFullRepair && repairedIds?.cid) {
                if (historyCleanupMode !== "off" || explicitEphemeralFlag) {
                  scheduleImmediateCidCleanup({
                    cid: repairedIds.cid,
                    connectionId,
                    authUser,
                    reason: "repair_oneshot",
                    proxyOptions,
                  }).catch(() => {});
                }
              }
            } catch (repairErr) {
              if (usedDeltaRepair && repairErr?.status === 504) {
                recordDeltaTimeout(state);
              }
              log?.warn?.(
                "GEMINI-WEB",
                `Tool JSON auto-repair skipped after error: ${repairErr?.message || repairErr}`
              );
            }
          }

          const finalInspection = toolRepaired
            ? inspectToolCallExtraction(fullText, requestedTools)
            : inspection;
          if (!turnSafetyBlocked && extractGeminiSafetyBlockNotice(fullText).matched) {
            turnSafetyBlocked = true;
          }
          if (turnSafetyBlocked || finalInspection.hasRemainingRawToolMarkup) {
            invalidateCorruptSessionCid(
              finalCid,
              turnSafetyBlocked ? "safety_blocked" : "partial_tool_truncation"
            );
          }

          return { fullText, fullReasoning, answeredModelName, finalCid, toolRepaired };
        };

        if (stream) {
          const cid = `chatcmpl-gwe-${crypto.randomUUID().slice(0, 12)}`;
          const created = Math.floor(Date.now() / 1000);
          const encoder = new TextEncoder();
          let writer = null;

          const readable = new ReadableStream(
            {
              async start(controller) {
                writer = createSafeSseWriter(controller, encoder);
                writer.startKeepalive(keepaliveIntervalMs);
                try {
                  const { fullText, fullReasoning } = await runToolTurnAndRepair();
                  if (writer.isClosed() || turnSignal.aborted) {
                    writer.close();
                    return;
                  }
                  const toolResponse = await buildGeminiToolResponse(
                    fullText,
                    requestedTools,
                    true,
                    requestedModelId,
                    cid,
                    created,
                    prompt,
                    fullReasoning
                  );
                  writer.stopKeepalive();
                  const reader = toolResponse.body?.getReader?.();
                  if (reader) {
                    const textDecoder = new TextDecoder("utf-8");
                    try {
                      while (!writer.isClosed()) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        const text =
                          typeof value === "string"
                            ? value
                            : textDecoder.decode(value, { stream: true });
                        if (text) writer.enqueue(text);
                      }
                      const tail = textDecoder.decode();
                      if (tail) writer.enqueue(tail);
                    } finally {
                      try {
                        reader.releaseLock();
                      } catch {
                        /* ignore */
                      }
                    }
                  } else {
                    const bodyText = await toolResponse.text().catch(() => "");
                    if (bodyText) writer.enqueue(bodyText);
                  }
                  writer.close();
                } catch (streamErr) {
                  log?.warn?.(
                    "GEMINI-WEB",
                    `Tool stream interrupted: ${streamErr?.message || streamErr}`
                  );
                  writer?.stopKeepalive();
                  writer?.enqueue(
                    `data: ${JSON.stringify({
                      error: { message: streamErr?.message || "gemini-web stream failed" },
                    })}\n\n`
                  );
                  writer?.enqueue(SSE_DONE);
                  writer?.close();
                } finally {
                  writer?.stopKeepalive();
                  if (signal) signal.removeEventListener("abort", onParentSignalAbort);
                  if (typeof iterator.return === "function") {
                    await iterator.return().catch(() => {});
                  }
                  endTurn();
                }
              },
              async cancel() {
                writer?.markClosed();
                turnAbortController.abort();
                if (signal) signal.removeEventListener("abort", onParentSignalAbort);
                endTurn();
              },
            },
            { highWaterMark: 16384 }
          );

          streamOwnedTurn = true;
          return {
            response: new Response(readable, {
              status: 200,
              headers: {
                ...SSE_HEADERS_NO_BUFFER,
                ...buildGeminiDiagnosticHeaders(earlyAnsweredModel, earlyCid, earlyEphemeral),
              },
            }),
            url: PROCESS_SESSION_URL,
            headers: MASKED_LOG_HEADERS,
            transformedBody: safeTransformedBody,
          };
        }

        const {
          fullText,
          fullReasoning,
          answeredModelName,
          finalCid,
          toolRepaired,
        } = await runToolTurnAndRepair();
        const cid = `chatcmpl-gwe-${crypto.randomUUID().slice(0, 12)}`;
        const created = Math.floor(Date.now() / 1000);
        const toolResponse = await buildGeminiToolResponse(
          fullText,
          requestedTools,
          false,
          requestedModelId,
          cid,
          created,
          prompt,
          fullReasoning
        );
        const diagHeaders = buildGeminiDiagnosticHeaders(answeredModelName, finalCid);
        for (const [k, v] of Object.entries(diagHeaders)) {
          toolResponse.headers.set(k, v);
        }
        if (toolRepaired) {
          toolResponse.headers.set("x-9router-gemini-tool-repaired", "1");
        }
        return {
          response: toolResponse,
          url: PROCESS_SESSION_URL,
          headers: MASKED_LOG_HEADERS,
          transformedBody: safeTransformedBody,
        };
      }

      if (stream) {
        const earlyAnsweredModel =
          firstStep?.value?.answeredModelName ||
          firstStep?.value?.ids?.answered_model_name ||
          null;
        const earlyCid =
          firstStep?.value?.cid ||
          firstStep?.value?.ids?.cid ||
          activeConversation?.cid ||
          null;
        const earlyEphemeral =
          firstStep?.value?.shouldCleanupCid || (isEphemeralTurn && !wantsTemporaryFlag)
            ? "cleanup"
            : isEphemeralTurn
              ? "temporary"
              : null;

        const chunkId = `chatcmpl-gwe-${crypto.randomUUID().slice(0, 12)}`;
        const created = Math.floor(Date.now() / 1000);
        const encoder = new TextEncoder();
        let writer = null;

        const readable = new ReadableStream(
          {
            async start(controller) {
              writer = createSafeSseWriter(controller, encoder);
              writer.startKeepalive(keepaliveIntervalMs);
              let streamedText = "";
              let streamedReasoning = "";
              let streamSafetyBlocked = false;
              let streamFinalCid = earlyCid;
              const enqueueEvent = (event) => {
                if (!event || writer.isClosed()) return;
                if (event.shouldCleanupCid) {
                  shouldCleanupAfterTurn = true;
                }
                if (event.cid && !streamFinalCid) {
                  streamFinalCid = event.cid;
                }
                if (event.type === "safety_blocked") {
                  streamSafetyBlocked = true;
                } else if (event.type === "reasoning" && event.delta) {
                  streamedReasoning += event.delta;
                  writer.enqueue(
                    `data: ${JSON.stringify(
                      formatStreamChunk(
                        null,
                        requestedModelId,
                        null,
                        event.delta,
                        chunkId,
                        created
                      )
                    )}\n\n`
                  );
                } else if (event.type === "text" && event.delta) {
                  streamedText += event.delta;
                  if (!streamSafetyBlocked && extractGeminiSafetyBlockNotice(streamedText).matched) {
                    streamSafetyBlocked = true;
                  }
                  writer.enqueue(
                    `data: ${JSON.stringify(
                      formatStreamChunk(
                        event.delta,
                        requestedModelId,
                        null,
                        null,
                        chunkId,
                        created
                      )
                    )}\n\n`
                  );
                } else if (event.type === "ids") {
                  if (event.ids?.cid) {
                    streamFinalCid = event.ids.cid;
                  }
                  if (!streamSafetyBlocked) {
                    persistIds(event.ids, event.shouldCleanupCid);
                  }
                }
              };

              try {
                let preTextRetried = false;
                while (true) {
                  try {
                    if (!firstStep.done) {
                      enqueueEvent(firstStep.value);
                      while (!writer.isClosed() && !turnSignal.aborted) {
                        const next = await iterator.next();
                        if (next.done) break;
                        enqueueEvent(next.value);
                      }
                    }
                    break;
                  } catch (innerErr) {
                    const canMidStreamRetry =
                      !preTextRetried &&
                      allowPreContentRetry &&
                      streamedText === "" &&
                      !writer.isClosed() &&
                      !turnSignal.aborted &&
                      (innerErr?.status === 504 || isRecoverableDeltaSessionError(innerErr));
                    if (!canMidStreamRetry) {
                      throw innerErr;
                    }
                    preTextRetried = true;
                    log?.warn?.(
                      "GEMINI-WEB",
                      `Retrying stream once before first text token after error: ${innerErr?.message || innerErr}`
                    );
                    if (typeof iterator.return === "function") {
                      await iterator.return().catch(() => {});
                    }
                    if (plan.sessionMode === "delta") {
                      if (innerErr?.status === 504) {
                        recordDeltaTimeout(state);
                      }
                      clearConnectionConversationState(sessionKey, connectionId, requestBody);
                    }
                    const nextPlan = await prepareTurnExecution(true);
                    plan = nextPlan;
                    iterator = plan.turnGenerator[Symbol.asyncIterator]();
                    firstStep = await iterator.next();
                  }
                }
                if (streamSafetyBlocked || extractGeminiSafetyBlockNotice(streamedText).matched) {
                  invalidateCorruptSessionCid(streamFinalCid, "safety_blocked");
                } else if (plan.sessionMode === "delta" && streamedText) {
                  recordDeltaSuccess(state);
                }
                if (!writer.isClosed()) {
                  writer.stopKeepalive();
                  const streamUsage = estimateGeminiWebTokens(
                    prompt,
                    streamedText,
                    streamedReasoning
                  );
                  writer.enqueue(
                    `data: ${JSON.stringify(
                      formatStreamChunk(
                        "",
                        requestedModelId,
                        "stop",
                        null,
                        chunkId,
                        created,
                        streamUsage
                      )
                    )}\n\n`
                  );
                  writer.enqueue(SSE_DONE);
                }
                writer.close();
              } catch (streamErr) {
                log?.warn?.("GEMINI-WEB", `Stream interrupted: ${streamErr?.message || streamErr}`);
                writer?.stopKeepalive();
                writer?.enqueue(
                  `data: ${JSON.stringify({
                    error: { message: streamErr?.message || "gemini-web stream failed" },
                  })}\n\n`
                );
                writer?.enqueue(SSE_DONE);
                writer?.close();
              } finally {
                writer?.stopKeepalive();
                if (signal) signal.removeEventListener("abort", onParentSignalAbort);
                if (typeof iterator.return === "function") {
                  await iterator.return().catch(() => {});
                }
                endTurn();
              }
            },
            async cancel() {
              writer?.markClosed();
              turnAbortController.abort();
              if (signal) signal.removeEventListener("abort", onParentSignalAbort);
              endTurn();
            },
          },
          { highWaterMark: 16384 }
        );

        streamOwnedTurn = true;
        return {
          response: new Response(readable, {
            status: 200,
            headers: {
              ...SSE_HEADERS_NO_BUFFER,
              ...buildGeminiDiagnosticHeaders(earlyAnsweredModel, earlyCid, earlyEphemeral),
            },
          }),
          url: PROCESS_SESSION_URL,
          headers: MASKED_LOG_HEADERS,
          transformedBody: safeTransformedBody,
        };
      }

      // Non-streaming JSON response
      let fullText = "";
      let fullReasoning = "";
      let answeredModelName = null;
      let finalCid = activeConversation?.cid || null;
      let jsonSafetyBlocked = false;
      const consumeJsonEvent = (event) => {
        if (!event) return;
        if (event.shouldCleanupCid) {
          shouldCleanupAfterTurn = true;
        }
        if (event.answeredModelName && !answeredModelName) {
          answeredModelName = event.answeredModelName;
        }
        if (event.cid && !finalCid) {
          finalCid = event.cid;
        }
        if (event.type === "safety_blocked") {
          jsonSafetyBlocked = true;
        } else if (event.type === "reasoning" && event.delta) {
          fullReasoning += event.delta;
        } else if (event.type === "text" && event.delta) {
          fullText += event.delta;
          if (!jsonSafetyBlocked && extractGeminiSafetyBlockNotice(fullText).matched) {
            jsonSafetyBlocked = true;
          }
        } else if (event.type === "ids") {
          if (event.ids?.answered_model_name) {
            answeredModelName = event.ids.answered_model_name;
          }
          if (event.ids?.cid) {
            finalCid = event.ids.cid;
          }
          if (!jsonSafetyBlocked) {
            persistIds(event.ids, event.shouldCleanupCid);
          }
        }
      };

      try {
        if (!firstStep.done) {
          consumeJsonEvent(firstStep.value);
          while (true) {
            const next = await iterator.next();
            if (next.done) break;
            consumeJsonEvent(next.value);
          }
        }
        if (jsonSafetyBlocked || extractGeminiSafetyBlockNotice(fullText).matched) {
          invalidateCorruptSessionCid(finalCid, "safety_blocked");
        } else if (plan.sessionMode === "delta" && (fullText || finalCid)) {
          recordDeltaSuccess(state);
        }
      } finally {
        if (typeof iterator.return === "function") {
          await iterator.return().catch(() => {});
        }
      }

      const nonStreamUsage = estimateGeminiWebTokens(prompt, fullText, fullReasoning);
      return {
        response: new Response(
          JSON.stringify(
            formatChatCompletion(fullText, requestedModelId, "stop", fullReasoning, nonStreamUsage)
          ),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              ...buildGeminiDiagnosticHeaders(answeredModelName, finalCid),
            },
          }
        ),
        url: PROCESS_SESSION_URL,
        headers: MASKED_LOG_HEADERS,
        transformedBody: safeTransformedBody,
      };
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) {
        throw error;
      }

      const rawMessage = error instanceof Error ? error.message : String(error || "Unknown error");
      const status =
        error instanceof ChannelAuthError
          ? 401
          : Number.isInteger(error?.status) && error.status >= 400
            ? error.status
            : 502;
      const extraHeaders = {};
      if (error?.retryAfter) {
        extraHeaders["Retry-After"] = String(error.retryAfter);
      }

      return {
        response: errorResponse(status, rawMessage, extraHeaders),
        url: PROCESS_SESSION_URL,
        headers: MASKED_LOG_HEADERS,
        transformedBody: { model: requestedModelId },
      };
    } finally {
      if (!streamOwnedTurn) {
        if (signal) signal.removeEventListener("abort", onParentSignalAbort);
        endTurn();
      }
    }
  }

  /**
   * Generate image(s) through the Gemini web UI's built-in image generation,
   * then download the rendered image in-page as base64.
   * Used by the /v1/images/generations adapter.
   *
   * @returns {Promise<Array<{ b64: string, mime: string, width?: number, height?: number }>>}
   */
  async generateMedia({ prompt, n = 1, size, credentials, signal }) {
    if (!prompt) throw new Error("prompt is required for image generation");
    const cookie = resolveGeminiWebCookie(credentials);
    if (!cookie) throw new Error("Missing Gemini cookies");

    const results = [];
    for (let i = 0; i < Math.max(1, n); i++) {
      let browser = null;
      let context = null;
      try {
        const { acquireGeminiBrowser } = await import("./gemini-web/browserLease.js");
        browser = await acquireGeminiBrowser(launchGeminiChromium);
        context = await browser.newContext({ userAgent: GEMINI_USER_AGENT });
        await context.addCookies(toPlaywrightCookies(cookie, ".google.com"));
        const page = await context.newPage();
        const readQuota = await openGeminiApp(page);
        const inputEl = await waitForGeminiComposer(page, readQuota);
        await inputEl.click();
        await page.keyboard.insertText(buildImagePrompt(prompt, size));
        await page.waitForTimeout(300);
        await page.keyboard.press("Enter");
        const media = await waitForGeminiImage(page, { signal });
        results.push(media);
      } finally {
        try {
          await context?.close();
        } catch {
          /* ignore close errors */
        }
        if (browser) {
          const { releaseGeminiBrowser } = await import("./gemini-web/browserLease.js");
          await releaseGeminiBrowser(browser);
        }
      }
    }
    return results;
  }
}

export default GeminiWebExecutor;
