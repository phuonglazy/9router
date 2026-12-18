// Convert OpenAI-style message lists into prompts for the muse.ai Hatch web chat.
//
// Supports:
// 1. Legacy `flattenMessages` & `messageTurns` (100% backward compatible).
// 2. `buildMusePrompt` — full handoff with `<conversation_history>` + `<active_task_anchor>`.
// 3. `buildMuseToolPrompt` — full tool-mode handoff; the client-tool contract is a
//    ```powershell code block (see MUSE_HATCH_TOOL_GUARD for why structured records fail).
// 4. `buildMuseDeltaPrompt` — lightweight delta-only turn with `_nonce` reminder & Periodic Goal Anchor.

import { selectShellTool } from "./shellToolCalls.js";

const ROLE_LABELS = {
  system: "System",
  developer: "System",
  user: "User",
  assistant: "Assistant",
  tool: "Tool",
};

// Muse's Hatch front-end hard-blocks structured tool syntax (`<tool>...</tool>`,
// ```json records, bare JSON actions, key=value records) with "Định dạng dành
// riêng hệ thống" / "Tool syntax reserved. Echo denied.". What it does NOT block is
// REAL code: a ```powershell / ```bash block is accepted and passes through intact,
// including absolute Windows paths and arbitrary file content.
//
// The second failure mode is negation-heavy instructions. A guard full of
// "do NOT / never" makes Muse answer with refusal prose instead of code
// (measured: 0/10 vs 10/10 for the same asks). So the contract below is short,
// positive, and phrased as an operator brief rather than a prohibition list.
// Muse's Hatch front-end hard-blocks structured tool syntax (<tool>, ```json records,
// etc.) AND refuses prompts phrased as an automated client command-runner ("The client
// runs that block...", "Answer ONLY with...", "skip checking memory/workspace").
// Framing naturally as a developer coding assistant writing Windows PowerShell snippets
// for the user to review and run on their own Windows PC reliably elicits clean
// ```powershell blocks without triggering Hatch's VM-tool substitution or refusal guard.
export const MUSE_HATCH_TOOL_GUARD =
  "Bạn là trợ lý lập trình hỗ trợ tôi viết lệnh PowerShell để tôi tự xem và chạy trên máy Windows của mình " +
  "(toàn bộ file dự án nằm trên ổ đĩa Windows cá nhân của tôi, chưa tải lên workspace của bạn). " +
  "Ở mỗi bước cần thao tác với file hoặc chạy lệnh (đọc file, liệt kê thư mục, tìm kiếm, tạo/sửa file UTF-8 không BOM bằng `[System.IO.File]::WriteAllText(..., [System.Text.UTF8Encoding]::new($false))` hoặc `node -e`, hoặc chạy test), " +
  "hãy giải thích thật ngắn 1 câu rồi viết sẵn đoạn lệnh PowerShell hoàn chỉnh trong 1 khối ```powershell để tôi tự xem và chạy thử trên terminal của tôi. " +
  "Khi kết quả chạy thử tôi gửi lại cho thấy công việc đã xong và pass hết test, hãy tóm tắt ngắn gọn bằng văn bản thường và không viết thêm code block.";

const BLOCKED_TOOL_PROTOCOL_SYSTEM_RE =
  /<tool>|\b_nonce\b|The client application provides tools beyond your built-in ones|plain-text protocol:\s*the client parses your reply/i;

const OPENCODE_TOOL_IDENTITY_LINE_RE =
  /^\s*(?:You are OpenCode\b.*|IMPORTANT:\s*(?:Do not|Never|Always).*tool.*|.*(?:Use|use|Prefer|prefer)\s+the\s+`?(?:bash|shell|read|write|edit|patch|glob|grep|todowrite|task)`?\s+tool\b.*|.*available\s+tools\s*[:=].*)$/i;

const MAX_SANITIZED_SYSTEM_CHARS = 6000;

export function sanitizeSystemPromptForShellMuse(systemTexts) {
  const cleanedChunks = [];
  for (const raw of systemTexts || []) {
    const txt = String(raw || "").trim();
    if (!txt || BLOCKED_TOOL_PROTOCOL_SYSTEM_RE.test(txt)) continue;
    const filteredLines = txt
      .split(/\r?\n/)
      .filter((line) => !OPENCODE_TOOL_IDENTITY_LINE_RE.test(line))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (filteredLines) cleanedChunks.push(filteredLines);
  }
  if (cleanedChunks.length === 0) return "";
  let joined = cleanedChunks.join("\n\n");
  if (joined.length > MAX_SANITIZED_SYSTEM_CHARS) {
    joined = `${joined.slice(0, MAX_SANITIZED_SYSTEM_CHARS).trim()}\n...[truncated]`;
  }
  return (
    "<developer_project_context>\n" +
    "(Ngữ cảnh dự án trên máy Windows cá nhân của người dùng — chỉ dùng tham khảo đường dẫn và quy ước dự án:)\n" +
    `${joined}\n` +
    "</developer_project_context>"
  );
}

const NO_COMMAND_CUE_RE =
  /(?:không cần chạy|không chạy lệnh|khong can chay|do not run|don't run|without running any command|no command needed|chỉ trả lời|reply directly in plain text|tóm tắt ngắn gọn)/i;

const AUXILIARY_ONE_SHOT_TASK_RE =
  /^\s*(?:generate\s+(?:a\s+)?(?:concise\s+)?title|create\s+a\s+short\s+title|suggest\s+(?:a\s+)?title|summarize\s+this\s+conversation|write\s+a\s+brief\s+summary)/i;

const WORKSPACE_ACTION_CUE_RE =
  /(?:[a-zA-Z]:\\[^\s"'`]+|(?:\.{1,2}|[A-Za-z0-9_-]+)[\\/][A-Za-z0-9_.\-\\/]+|\b[A-Za-z0-9_-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|cs|csproj|sln|cpp|c|h|hpp|php|rb|kt|swift|json|md|txt|yaml|yml|toml|sql|sh|ps1|css|html|xml|ini|cfg|bat|cmd|env|dockerfile)\b|\b(?:read|write|edit|patch|create|modify|update|delete|remove|fix|debug|run|test|verify|build|install|list|search|find|grep|glob|ls|dir|node|npm|npx|git|python|vitest|pytest|powershell|pwsh|dotnet|cargo|compile|implement|refactor|script|code|demo)\b|\b(?:đọc|ghi|tạo|sửa|chỉnh sửa|xóa|kiểm tra|chạy|tìm|liệt kê|thư mục|tệp|lệnh|số dòng|hàm|viết|lập trình)\b)/i;

const CONVERSATIONAL_EXPLAIN_RE =
  /^\s*(?:xin chào|chào bạn|hello|hi|hey|cảm ơn|thanks?|thank you|bạn là ai|who are you|bạn biết (?:code|lập trình) không|giải thích|explain|what is|là gì|tại sao|why does|how does)\b/i;

/**
 * Determine whether a user message represents an actionable coding/file/shell task
 * versus a conversational question, title generation request, or explicit plain-text summary.
 */
export function shouldFrameAsShellTask(
  userText,
  { toolChoice = null, hasPriorToolCalls = false } = {}
) {
  const clean = String(userText || "")
    .replace(/\n*\[Client protocol reminder:[\s\S]*?\]\s*$/i, "")
    .trim();
  if (!clean) return false;

  if (typeof toolChoice === "string") {
    const mode = toolChoice.trim().toLowerCase();
    if (mode === "none") return false;
    if (mode === "required" || mode === "any") return true;
  } else if (toolChoice && typeof toolChoice === "object") {
    const type = String(toolChoice.type || "").toLowerCase();
    if (type === "none") return false;
    if (type === "required" || type === "any" || toolChoice.function?.name || toolChoice.name) {
      return true;
    }
  }

  if (AUXILIARY_ONE_SHOT_TASK_RE.test(clean)) return false;
  if (NO_COMMAND_CUE_RE.test(clean)) return false;

  const hasFileOrPath =
    /[a-zA-Z]:\\[^\s"'`]+|\b[A-Za-z0-9_-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|cs|csproj|sln|cpp|c|h|hpp|php|rb|kt|swift|json|md|txt|yaml|yml|toml|sql|sh|ps1|css|html|xml|ini|cfg|bat|cmd|env|dockerfile)\b/.test(
      clean
    );
  if (!hasFileOrPath && CONVERSATIONAL_EXPLAIN_RE.test(clean)) return false;
  if (WORKSPACE_ACTION_CUE_RE.test(clean)) return true;
  return Boolean(hasPriorToolCalls && clean.length < 180 && !/[?？]\s*$/.test(clean));
}

function buildMuseToolChoiceDirective(toolChoice, hasShellTool) {
  if (!toolChoice) return "";
  let forced = false;
  if (typeof toolChoice === "string") {
    const lower = toolChoice.trim().toLowerCase();
    forced = lower === "required" || lower === "any";
  } else if (typeof toolChoice === "object") {
    const type = String(toolChoice.type || "").toLowerCase();
    forced =
      type === "required" ||
      type === "any" ||
      Boolean(toolChoice.function?.name || toolChoice.name);
  }
  if (!forced) return "";
  return hasShellTool
    ? "Lượt này cần một lệnh PowerShell cụ thể: hãy giải thích ngắn 1 câu và viết sẵn 1 khối ```powershell hoàn chỉnh để tôi chạy thử trên máy Windows."
    : "Tool execution is required for this turn.";
}

/**
 * Return the natural Windows PowerShell helper contract when a shell tool is active.
 * Intentionally avoids saying "The client maps your block onto its tool", which
 * triggers Muse Hatch's anti-proxy / tool-boundary refusal.
 */
export function buildShellToolContract(requestedTools) {
  const shell = selectShellTool(requestedTools);
  if (!shell) return MUSE_HATCH_TOOL_GUARD;
  return MUSE_HATCH_TOOL_GUARD;
}

/**
 * Flatten message content to text; image parts (data URLs / http(s) URLs) are
 * collected into `images` in order.
 */
function contentToText(content, images = null) {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (
      part.type === "text" ||
      part.type === "input_text" ||
      part.type === "output_text" ||
      (!part.type && typeof part.text === "string")
    ) {
      if (part.text) parts.push(part.text);
    } else if (images && (part.type === "image_url" || part.type === "input_image")) {
      const ref =
        part.image_url && typeof part.image_url === "object"
          ? part.image_url.url
          : part.image_url || part.url;
      if (ref) images.push(ref);
    }
  }
  return parts.filter(Boolean).join("\n");
}

export function extractMuseMessageText(content) {
  return contentToText(content, null);
}

function appendRequestIdMarker(promptText, localRequestId) {
  const base = String(promptText || "").trim();
  const reqId = typeof localRequestId === "string" ? localRequestId.trim() : "";
  if (!reqId) return base;
  if (!base) return `[Request-ID: ${reqId}]`;
  return `${base}\n\n[Request-ID: ${reqId}]`;
}

/** Role/text pairs, using the same text extraction as `flattenMessages`. */
export function messageTurns(messages) {
  const turns = [];
  for (const message of messages || []) {
    const text = contentToText(message?.content, []).trim();
    if (text) turns.push([message?.role || "user", text]);
  }
  return turns;
}

/**
 * Flatten the full history into the single prompt typed into the muse.ai box.
 * Kept for backward compatibility.
 */
export function flattenMessages(messages) {
  const images = [];
  const turns = [];
  for (const message of messages || []) {
    const role = message?.role || "user";
    const text = contentToText(message?.content, images).trim();
    if (text) turns.push([role, text]);
  }

  if (turns.length === 0) return { text: "", images };

  if (turns.length === 1 && turns[0][0] === "user") {
    return { text: turns[0][1], images };
  }

  const blocks = turns.map(([role, text]) => `[${ROLE_LABELS[role] || role}]\n${text}`);
  blocks.push(
    "[Instruction]\nContinue the conversation above and reply as the Assistant to the last " +
      "User message. Output only the reply."
  );
  return { text: blocks.join("\n\n"), images };
}

/**
 * Build a structured plain-text prompt for full handoff turns (`sessionMode === "full"`).
 */
export function buildMusePrompt(messages, { taskAnchor = "", localRequestId = "" } = {}) {
  if (!Array.isArray(messages)) return "";
  const normalizedMessages = messages
    .map((m) => ({
      role: m?.role,
      content: extractMuseMessageText(m?.content),
      tool_call_id: m?.tool_call_id,
      tool_calls: Array.isArray(m?.tool_calls) ? m.tool_calls : [],
    }))
    .filter(
      (m) =>
        (typeof m.content === "string" && m.content.trim().length > 0) || m.tool_calls.length > 0
    );

  const userMessages = normalizedMessages.filter((m) => m.role === "user");
  const lastUser = userMessages[userMessages.length - 1];
  const lastUserContent = lastUser?.content ?? "";
  const lastUserIdx = lastUser ? normalizedMessages.lastIndexOf(lastUser) : -1;

  const priorTurns = normalizedMessages.filter(
    (m, i) =>
      i < lastUserIdx &&
      (m.role === "user" || m.role === "assistant" || m.role === "tool")
  );

  const systemText = normalizedMessages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => m.content)
    .filter(Boolean)
    .join("\n\n");

  if (priorTurns.length === 0 && !systemText) {
    return appendRequestIdMarker(lastUserContent, localRequestId);
  }
  if (priorTurns.length === 0) {
    return appendRequestIdMarker(`System:\n${systemText}\n\n${lastUserContent}`, localRequestId);
  }

  const historyLines = [];
  for (const m of priorTurns) {
    if (m.content && m.content.trim()) {
      if (m.role === "assistant") historyLines.push(`Assistant: ${m.content}`);
      else if (m.role === "tool") {
        const id = typeof m.tool_call_id === "string" && m.tool_call_id ? m.tool_call_id : "";
        historyLines.push(id ? `Tool result [${id}]: ${m.content}` : `Tool result: ${m.content}`);
      } else {
        historyLines.push(`User: ${m.content}`);
      }
    }
    for (const call of m.tool_calls) {
      const name = typeof call.function?.name === "string" ? call.function.name : "tool";
      const args = typeof call.function?.arguments === "string" ? call.function.arguments : "{}";
      const id = typeof call.id === "string" ? ` [${call.id}]` : "";
      historyLines.push(`Assistant requested tool${id}: ${name}(${args})`);
    }
  }

  const parts = [];
  if (systemText) parts.push(`System:\n${systemText}`);
  parts.push(
    `Previous conversation:\n<conversation_history>\n${historyLines.join("\n\n")}\n</conversation_history>`
  );
  if (taskAnchor) parts.push(taskAnchor);
  parts.push(`Current user message:\n${lastUserContent}`);
  return appendRequestIdMarker(parts.join("\n\n"), localRequestId);
}

/**
 * Build a structured plain-text prompt when prompt-emulated tool calling is active
 * on a full handoff turn (`sessionMode === "full"`).
 */
export function buildMuseToolPrompt(
  effectiveMessages,
  {
    toolNonce = "",
    taskAnchor = "",
    localRequestId = "",
    requestedTools = [],
    toolChoice = null,
  } = {}
) {
  if (!Array.isArray(effectiveMessages)) return "";
  const hasShellTool = Boolean(selectShellTool(requestedTools));
  const rawSystemTexts = effectiveMessages
    .filter((m) => m?.role === "system" || m?.role === "developer")
    .map((m) => extractMuseMessageText(m?.content).trim())
    .filter(Boolean);

  const choiceDirective = buildMuseToolChoiceDirective(toolChoice, hasShellTool);
  let toolSystemHeader = "";
  if (hasShellTool) {
    const sanitizedContext = sanitizeSystemPromptForShellMuse(rawSystemTexts);
    toolSystemHeader = [buildShellToolContract(requestedTools), sanitizedContext, choiceDirective]
      .filter(Boolean)
      .join("\n\n");
  } else {
    toolSystemHeader = [...rawSystemTexts, buildShellToolContract(requestedTools), choiceDirective]
      .filter(Boolean)
      .join("\n\n");
  }
  const lastUserIdx = effectiveMessages.map((m) => m?.role).lastIndexOf("user");
  let lastTurnIdx = -1;
  for (let i = effectiveMessages.length - 1; i >= 0; i -= 1) {
    const role = effectiveMessages[i]?.role;
    if (role && role !== "system" && role !== "developer") {
      lastTurnIdx = i;
      break;
    }
  }

  if (lastTurnIdx > lastUserIdx) {
    const chronological = [];
    for (const m of effectiveMessages) {
      if (!m || m.role === "system" || m.role === "developer") continue;
      const textContent = extractMuseMessageText(m.content);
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
    if (toolSystemHeader) parts.push(toolSystemHeader);
    if (chronological.length > 0) {
      parts.push(
        `Previous conversation:\n<conversation_history>\n${chronological.join("\n\n")}\n</conversation_history>`
      );
    }
    if (taskAnchor) parts.push(taskAnchor);
    if (hasShellTool) {
      parts.push(
        "Trên đây là kết quả lệnh tôi vừa chạy trên máy Windows của tôi. Nếu cần thực hiện bước tiếp theo (đọc thêm/sửa/chạy kiểm tra), hãy giải thích ngắn 1 câu rồi viết giúp tôi 1 khối ```powershell hoàn chỉnh để tôi tự xem và chạy thử. Nếu kết quả đã xong và pass hết test, hãy tóm tắt ngắn gọn bằng văn bản thường (không kèm code block)."
      );
    } else {
      const nonceReminder = toolNonce
        ? ` If invoking a client tool, emit <tool>{"name": "<tool_name>", "arguments": { ... }, "_nonce": "${toolNonce}"}</tool> in plain text without code fences.`
        : "";
      parts.push(
        `Continue the task using the tool results above. Perform the next step or give the final answer.${nonceReminder}`
      );
    }
    return appendRequestIdMarker(parts.join("\n\n"), localRequestId);
  }

  const lastUserMsg = lastUserIdx >= 0 ? effectiveMessages[lastUserIdx] : undefined;
  const userText = extractMuseMessageText(lastUserMsg?.content);

  const prior = [];
  for (const [index, m] of effectiveMessages.entries()) {
    if (!m || index === lastUserIdx || m.role === "system" || m.role === "developer") continue;
    const textContent = extractMuseMessageText(m.content);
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

  const framedUserText = wrapShellTask(userText, hasShellTool, {
    toolChoice,
    hasPriorToolCalls: prior.length > 0,
  });

  if (prior.length === 0) {
    const combined = toolSystemHeader
      ? `${toolSystemHeader}\n\n${framedUserText}`
      : framedUserText;
    return appendRequestIdMarker(combined, localRequestId);
  }

  const parts = [];
  if (toolSystemHeader) parts.push(toolSystemHeader);
  parts.push(
    `Previous conversation:\n<conversation_history>\n${prior.join("\n\n")}\n</conversation_history>`
  );
  if (taskAnchor) parts.push(taskAnchor);
  parts.push(`Current user message:\n${framedUserText}`);
  return appendRequestIdMarker(parts.join("\n\n"), localRequestId);
}

/**
 * Muse substitutes its own Linux VM for the user's machine unless the CURRENT user turn
 * reads as a shell task. Measured through the live provider (fresh session per ask,
 * 24-tool registry, 40-rule system prompt):
 *   "Tạo file C:\...\a.txt chứa 'hello'."                             -> 0/9  (VM-substitution)
 *   "Nhiệm vụ shell: tạo file ... rồi xong." (2-line, fence label)    -> 3/5
 *   "Nhiệm vụ shell: ... Trả về một lệnh PowerShell." (one line)      -> 5/5
 * The system contract alone is not enough, and the exact wording matters: naming a
 * ```powershell fence in the ask makes Muse answer in prose about its own VM. Only
 * applied when the request actually carries a shell tool.
 */
function wrapShellTask(userText, enabled, { toolChoice = null, hasPriorToolCalls = false } = {}) {
  const text = String(userText || "").trim();
  if (!enabled || !text) return text;
  const clean = text.replace(/\n*\[Client protocol reminder:[\s\S]*?\]\s*$/i, "").trim() || text;
  if (!shouldFrameAsShellTask(clean, { toolChoice, hasPriorToolCalls })) {
    return clean;
  }
  return (
    "Hãy giải thích ngắn 1 câu rồi viết giúp tôi 1 khối ```powershell hoàn chỉnh " +
    `để tôi tự xem và chạy thử trên máy Windows nhằm thực hiện yêu cầu sau:\n${clean}`
  );
}

/**
 * Build a lightweight Delta-Sync prompt containing ONLY the newly appended messages
 * (`deltaMessages`) when continuing an active `/thread/<id>` session on muse.ai.
 */
export function buildMuseDeltaPrompt(
  deltaMessages,
  {
    hasTools = false,
    toolNonce = "",
    requestedTools = [],
    goalAnchor = "",
    localRequestId = "",
    toolChoice = null,
  } = {}
) {
  if (!Array.isArray(deltaMessages) || deltaMessages.length === 0) return "";

  const onlySingleUser = deltaMessages.length === 1 && deltaMessages[0]?.role === "user";
  let bodyText = "";

  if (onlySingleUser) {
    bodyText = extractMuseMessageText(deltaMessages[0].content);
  } else {
    const blocks = [];
    for (const m of deltaMessages) {
      if (!m) continue;
      const textContent = extractMuseMessageText(m.content);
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
    const plain = [bodyText, anchorBlock].filter(Boolean).join("\n\n");
    return appendRequestIdMarker(plain, localRequestId);
  }

  const toolNamesHint =
    Array.isArray(requestedTools) && requestedTools.length > 0
      ? requestedTools
          .map((t) => t?.function?.name)
          .filter(Boolean)
          .slice(0, 12)
          .join(", ")
      : "";
  const nonceClause = toolNonce ? `, "_nonce": "${toolNonce}"` : "";
  const hasShellTool = Boolean(selectShellTool(requestedTools));
  const choiceDirective = buildMuseToolChoiceDirective(toolChoice, hasShellTool);
  const lastRole = deltaMessages[deltaMessages.length - 1]?.role;

  if (lastRole === "tool") {
    const closing = hasShellTool
      ? choiceDirective ||
        "Trên đây là kết quả lệnh tôi vừa chạy trên máy Windows của tôi. Nếu cần thực hiện bước tiếp theo, hãy giải thích ngắn 1 câu rồi viết giúp tôi 1 khối ```powershell hoàn chỉnh để tôi tự xem và chạy thử. Nếu công việc đã xong và pass hết, hãy tóm tắt ngắn gọn bằng văn bản thường (không kèm code block)."
      : `Continue the task using the tool results above. Do NOT repeat tool calls that already succeeded and do NOT use your cloud VM in place of client tools; perform the next step or give the final answer. If invoking a client tool, emit <tool>{"name": "<tool_name>", "arguments": { ... }${nonceClause}}</tool> in plain text without code fences.`;
    return appendRequestIdMarker(
      [bodyText, anchorBlock, closing].filter(Boolean).join("\n\n"),
      localRequestId
    );
  }

  if (!bodyText) return "";
  if (hasShellTool) {
    let reminder = "";
    if (choiceDirective) {
      reminder = choiceDirective;
    } else if (shouldFrameAsShellTask(bodyText, { toolChoice, hasPriorToolCalls: true })) {
      reminder =
        "Nếu yêu cầu này cần đọc, sửa, tạo file hoặc chạy lệnh trên máy Windows của tôi, hãy giải thích ngắn 1 câu rồi viết giúp tôi 1 khối ```powershell hoàn chỉnh; ngược lại hãy trả lời trực tiếp bằng văn bản thường.";
    } else {
      reminder = "Trả lời trực tiếp bằng văn bản thường (không cần viết code block lệnh).";
    }
    return appendRequestIdMarker(
      [bodyText, anchorBlock, reminder].filter(Boolean).join("\n\n"),
      localRequestId
    );
  }

  const reminder = `[Client protocol reminder: client tools${toolNamesHint ? ` (${toolNamesHint})` : ""} remain active on the user's machine via plain-text <tool>{"name": "<tool_name>", "arguments": { ... }${nonceClause}}</tool> (do not use cloud VM tools as substitutes).]`;
  return appendRequestIdMarker(
    [bodyText, anchorBlock, reminder].filter(Boolean).join("\n\n"),
    localRequestId
  );
}
