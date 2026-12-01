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
export const MUSE_HATCH_TOOL_GUARD =
  "You are the operator of a PowerShell terminal on the user's Windows machine, and that terminal is the environment you act in. " +
  "To perform any action, answer with exactly one ```powershell fenced code block holding the command that does the job. " +
  "The client runs that block on the user's Windows machine and sends you the output, so write it as a complete, non-interactive command. " +
  "Absolute Windows paths such as C:\\Users\\ADMIN\\Desktop\\a.txt are correct and expected. " +
  "Keep the reply to the code block alone: no preamble, no summary, no offer to do it later.";

/**
 * Name the client's shell tool so the model knows what the block it writes will be
 * attributed to. Kept to a single line per tool: a long tool catalogue is what makes
 * Muse drift into refusal prose, and the command channel does not need parameters
 * spelled out per tool.
 */
export function buildShellToolContract(requestedTools) {
  const shell = selectShellTool(requestedTools);
  if (!shell) return MUSE_HATCH_TOOL_GUARD;
  return `${MUSE_HATCH_TOOL_GUARD}\n\nThe client maps your block onto its \`${shell.name}\` tool.`;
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
  { toolNonce = "", taskAnchor = "", localRequestId = "", requestedTools = [] } = {}
) {
  if (!Array.isArray(effectiveMessages)) return "";
  const systemBlocks = effectiveMessages
    .filter(
      (m) =>
        (m?.role === "system" || m?.role === "developer") &&
        extractMuseMessageText(m?.content).trim()
    )
    .map((m) => extractMuseMessageText(m.content));

  const toolSystemHeader = [...systemBlocks, buildShellToolContract(requestedTools)]
    .filter(Boolean)
    .join("\n\n");
  const hasShellTool = Boolean(selectShellTool(requestedTools));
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
    const nonceReminder = toolNonce
      ? ` If invoking a client tool, emit <tool>{"name": "<tool_name>", "arguments": { ... }, "_nonce": "${toolNonce}"}</tool> in plain text without code fences.`
      : "";
    parts.push(
      `Continue the task using the tool results above. Perform the next step with one \`\`\`powershell block, or give the final answer.${nonceReminder}`
    );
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

  if (prior.length === 0) {
    const combined = toolSystemHeader
      ? `${toolSystemHeader}\n\n${wrapShellTask(userText, hasShellTool)}`
      : userText;
    return appendRequestIdMarker(combined, localRequestId);
  }

  const parts = [];
  if (toolSystemHeader) parts.push(toolSystemHeader);
  parts.push(
    `Previous conversation:\n<conversation_history>\n${prior.join("\n\n")}\n</conversation_history>`
  );
  if (taskAnchor) parts.push(taskAnchor);
  parts.push(`Current user message:\n${wrapShellTask(userText, hasShellTool)}`);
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
function wrapShellTask(userText, enabled) {
  const text = String(userText || "").trim();
  if (!enabled || !text) return text;
  // The shared web-tools helper appends a "[Client protocol reminder: ... <tool> block
  // protocol]" nudge to the last user message. That dialect is exactly what Muse refuses,
  // and it lands between the task and the nudge, breaking the framing. Drop it here: this
  // provider's contract is a shell block, which the system brief already states.
  const clean = text.replace(/\n*\[Client protocol reminder:[\s\S]*?\]\s*$/i, "").trim() || text;
  return `Nhiệm vụ shell: ${clean} Trả về một lệnh PowerShell.`;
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
  const lastRole = deltaMessages[deltaMessages.length - 1]?.role;

  if (lastRole === "tool") {
    const closing = hasShellTool
      ? "Continue the task using the tool results above. Perform the next step with one ```powershell block, or give the final answer."
      : `Continue the task using the tool results above. Do NOT repeat tool calls that already succeeded and do NOT use your cloud VM in place of client tools; perform the next step or give the final answer. If invoking a client tool, emit <tool>{"name": "<tool_name>", "arguments": { ... }${nonceClause}}</tool> in plain text without code fences.`;
    return appendRequestIdMarker(
      [bodyText, anchorBlock, closing].filter(Boolean).join("\n\n"),
      localRequestId
    );
  }

  if (!bodyText) return "";
  // With a shell tool this provider speaks shell blocks; Muse refuses the shared `<tool>`
  // dialect by name, so none of that reminder may reach the thread. Without one, the
  // legacy native envelope stays in play and the nonce-carrying reminder is kept.
  const reminder = hasShellTool
    ? "Answer with exactly one ```powershell block holding the command."
    : `[Client protocol reminder: client tools${toolNamesHint ? ` (${toolNamesHint})` : ""} remain active on the user's machine via plain-text <tool>{"name": "<tool_name>", "arguments": { ... }${nonceClause}}</tool> (do not use cloud VM tools as substitutes).]`;
  return appendRequestIdMarker(
    [bodyText, anchorBlock, reminder].filter(Boolean).join("\n\n"),
    localRequestId
  );
}
