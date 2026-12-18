// Pure deterministic context optimizer & active-task anchor builder for Gemini Web
// long-context multi-turn handoffs (`sessionMode === "full"`).
//
// Zero network calls, zero LLM calls, and zero mutation of input arrays/messages.

export const DEFAULT_HANDOFF_COMPACT_THRESHOLD_CHARS = 36000;
export const DEFAULT_RECENT_TURNS_KEEP = 8;
export const DEFAULT_OLD_TOOL_MAX_CHARS = 3000;
export const DEFAULT_OLD_TOOL_EDGE_CHARS = 1200;

export const READ_TOOL_RE =
  /(?:^|[_.-])(read|read_file|view_file|view_file_outline|cat|get_file|open_file)$/i;
export const WRITE_TOOL_RE =
  /(?:^|[_.-])(edit|edit_file|write|write_file|write_to_file|replace_file_content|multi_replace_file_content|patch|apply_patch|create_file|delete_file)$/i;

const FILE_PATH_KEYS = [
  "path",
  "file_path",
  "filePath",
  "TargetFile",
  "target_file",
  "filename",
  "file",
];

function stripProtocolReminder(text) {
  if (typeof text !== "string") return "";
  const idx = text.indexOf("[Client protocol reminder:");
  const raw = idx !== -1 ? text.slice(0, idx) : text;
  return raw.trim();
}

function extractRawText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (part) =>
          part &&
          (part.type === "text" || part.type === "input_text" || !part.type) &&
          typeof part.text === "string"
      )
      .map((part) => part.text)
      .join("\n");
  }
  return "";
}

function normalizeFilePath(rawPath) {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  return trimmed || "";
}

export function extractToolFilePath(rawArgs) {
  if (!rawArgs) return "";
  let parsed = rawArgs;
  if (typeof rawArgs === "string") {
    try {
      parsed = JSON.parse(rawArgs);
    } catch {
      const patchMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+([^\r\n]+)/m.exec(rawArgs);
      return patchMatch ? normalizeFilePath(patchMatch[1]) : "";
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";

  for (const key of FILE_PATH_KEYS) {
    if (typeof parsed[key] === "string" && parsed[key].trim()) {
      return normalizeFilePath(parsed[key]);
    }
  }

  for (const patchKey of ["patch", "input", "diff"]) {
    if (typeof parsed[patchKey] === "string") {
      const patchMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+([^\r\n]+)/m.exec(
        parsed[patchKey]
      );
      if (patchMatch) return normalizeFilePath(patchMatch[1]);
    }
  }

  return "";
}

function classifyToolName(name) {
  const clean = String(name || "").trim();
  if (!clean) return "other";
  if (WRITE_TOOL_RE.test(clean)) return "write";
  if (READ_TOOL_RE.test(clean)) return "read";
  return "other";
}

export function estimateMessagesCharLength(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    total += extractRawText(m.content).length;
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        total += String(tc?.function?.name || "").length;
        total +=
          typeof tc?.function?.arguments === "string"
            ? tc.function.arguments.length
            : JSON.stringify(tc?.function?.arguments || {}).length;
      }
    }
  }
  return total;
}

/**
 * Deterministically compact older `role: "tool"` outputs when a multi-turn conversation
 * exceeds `thresholdChars` and needs a full handoff (`sessionMode === "full"`):
 * 1. Deduplicates superseded `read_file` outputs when the same file was re-read or edited later.
 * 2. Truncates oversized older tool outputs (keeping both head and tail context).
 * Never modifies `system`, `developer`, `user`, or the last `recentTurnsKeep` messages.
 */
export function compactHandoffMessages(
  messages,
  {
    thresholdChars = DEFAULT_HANDOFF_COMPACT_THRESHOLD_CHARS,
    recentTurnsKeep = DEFAULT_RECENT_TURNS_KEEP,
    oldToolMaxChars = DEFAULT_OLD_TOOL_MAX_CHARS,
    oldToolEdgeChars = DEFAULT_OLD_TOOL_EDGE_CHARS,
  } = {}
) {
  const emptyStats = { supersededReads: 0, truncatedTools: 0, charsSaved: 0 };
  if (!Array.isArray(messages) || messages.length === 0) {
    return { messages: Array.isArray(messages) ? messages : [], compacted: false, stats: emptyStats };
  }

  const totalChars = estimateMessagesCharLength(messages);
  if (totalChars <= thresholdChars) {
    return { messages, compacted: false, stats: emptyStats };
  }

  const toolCallMetaById = new Map();
  const lastFileOpIndex = new Map();

  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m || typeof m !== "object") continue;

    if (Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls) {
        const callId = typeof call?.id === "string" ? call.id : "";
        const name = typeof call?.function?.name === "string" ? call.function.name : "";
        const kind = classifyToolName(name);
        const filePath = extractToolFilePath(call?.function?.arguments);
        if (callId) {
          toolCallMetaById.set(callId, { id: callId, name, kind, filePath });
        }
        if (kind === "write" && filePath) {
          const prev = lastFileOpIndex.get(filePath) ?? -1;
          if (i > prev) lastFileOpIndex.set(filePath, i);
        }
      }
    }

    if (m.role === "tool" && typeof m.tool_call_id === "string") {
      const meta = toolCallMetaById.get(m.tool_call_id);
      if (meta && (meta.kind === "read" || meta.kind === "write") && meta.filePath) {
        const prev = lastFileOpIndex.get(meta.filePath) ?? -1;
        if (i > prev) lastFileOpIndex.set(meta.filePath, i);
      }
    }
  }

  const recentBoundary = Math.max(0, messages.length - Math.max(0, recentTurnsKeep));
  let supersededReads = 0;
  let truncatedTools = 0;
  let charsSaved = 0;

  const nextMessages = messages.map((m, idx) => {
    if (!m || typeof m !== "object") return m;
    if (idx >= recentBoundary) return m;

    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      let modifiedCalls = false;
      const nextCalls = m.tool_calls.map((tc) => {
        const rawArgs = tc?.function?.arguments;
        if (typeof rawArgs !== "string" || rawArgs.length <= oldToolMaxChars) return tc;
        const toolName = typeof tc?.function?.name === "string" ? tc.function.name : "tool";
        const filePath = extractToolFilePath(rawArgs);
        const previewLen = Math.min(oldToolEdgeChars, 400);
        const omitted = Math.max(0, rawArgs.length - previewLen);
        const replacement = JSON.stringify({
          _compacted: true,
          tool: toolName,
          ...(filePath ? { filePath } : {}),
          omittedChars: omitted,
          preview: rawArgs.slice(0, previewLen),
        });
        if (replacement.length >= rawArgs.length) return tc;
        modifiedCalls = true;
        truncatedTools += 1;
        charsSaved += rawArgs.length - replacement.length;
        return {
          ...tc,
          function: {
            ...tc.function,
            arguments: replacement,
          },
        };
      });
      return modifiedCalls ? { ...m, tool_calls: nextCalls } : m;
    }

    if (m.role !== "tool") return m;

    const rawText = extractRawText(m.content);
    if (!rawText) return m;

    const callId = typeof m.tool_call_id === "string" ? m.tool_call_id : "";
    const meta = callId ? toolCallMetaById.get(callId) : null;

    if (meta && meta.kind === "read" && meta.filePath) {
      const latestIdx = lastFileOpIndex.get(meta.filePath) ?? -1;
      if (latestIdx > idx) {
        const replacement = `[Superseded earlier read of "${meta.filePath}" — this file was re-read or modified in a later turn; rely on the latest version below.]`;
        if (replacement.length < rawText.length) {
          supersededReads += 1;
          charsSaved += rawText.length - replacement.length;
          return { ...m, content: replacement };
        }
      }
    }

    if (rawText.length > oldToolMaxChars && oldToolEdgeChars * 2 + 80 < rawText.length) {
      const head = rawText.slice(0, oldToolEdgeChars);
      const tail = rawText.slice(rawText.length - oldToolEdgeChars);
      const omitted = rawText.length - head.length - tail.length;
      const truncated = `${head}\n\n[... ${omitted} chars omitted from older tool output ...]\n\n${tail}`;
      if (truncated.length < rawText.length) {
        truncatedTools += 1;
        charsSaved += rawText.length - truncated.length;
        return { ...m, content: truncated };
      }
    }

    return m;
  });

  if (charsSaved === 0) {
    return { messages, compacted: false, stats: emptyStats };
  }

  return {
    messages: nextMessages,
    compacted: true,
    stats: { supersededReads, truncatedTools, charsSaved },
  };
}

/**
 * Extract a concise single-line goal summary from the conversation's first user message.
 */
export function extractSessionGoalSummary(messages, maxChars = 160) {
  if (!Array.isArray(messages)) return "";
  const firstUser = messages.find((m) => m?.role === "user");
  if (!firstUser) return "";
  const cleaned = stripProtocolReminder(extractRawText(firstUser.content))
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Build a deterministic `<active_task_anchor>...</active_task_anchor>` block summarizing
 * the original goal, modified files, recently inspected files, and latest tool step
 * for multi-turn full handoffs. Returns `""` for short conversations.
 */
export function buildActiveTaskAnchor(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return "";

  const nonSystem = messages.filter(
    (m) => m && typeof m === "object" && m.role !== "system" && m.role !== "developer"
  );
  let toolCallTurns = 0;
  const allCalls = [];

  for (const m of nonSystem) {
    if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      toolCallTurns += 1;
      for (const call of m.tool_calls) {
        const name = typeof call?.function?.name === "string" ? call.function.name.trim() : "";
        if (!name) continue;
        allCalls.push({
          name,
          kind: classifyToolName(name),
          filePath: extractToolFilePath(call?.function?.arguments),
        });
      }
    }
  }

  if (nonSystem.length < 4 && toolCallTurns < 2) {
    return "";
  }

  const goal = extractSessionGoalSummary(messages, 220);
  const modifiedFiles = [];
  const modifiedSet = new Set();
  const inspectedFiles = [];
  const inspectedSet = new Set();

  for (let i = allCalls.length - 1; i >= 0; i -= 1) {
    const call = allCalls[i];
    if (call.kind === "write" && call.filePath && !modifiedSet.has(call.filePath)) {
      modifiedSet.add(call.filePath);
      if (modifiedFiles.length < 15) modifiedFiles.push(call.filePath);
    }
  }

  for (let i = allCalls.length - 1; i >= 0; i -= 1) {
    const call = allCalls[i];
    if (
      call.kind === "read" &&
      call.filePath &&
      !modifiedSet.has(call.filePath) &&
      !inspectedSet.has(call.filePath)
    ) {
      inspectedSet.add(call.filePath);
      if (inspectedFiles.length < 8) inspectedFiles.push(call.filePath);
    }
  }

  const lastCall = allCalls.length > 0 ? allCalls[allCalls.length - 1] : null;
  const latestStep = lastCall
    ? `${lastCall.name}${lastCall.filePath ? ` (${lastCall.filePath})` : ""}`
    : "";

  const lines = ["<active_task_anchor>"];
  if (goal) lines.push(`Original request: ${goal}`);
  if (modifiedFiles.length > 0) {
    lines.push(`Files modified in this session: ${modifiedFiles.join(", ")}`);
  }
  if (inspectedFiles.length > 0) {
    lines.push(`Recent files inspected: ${inspectedFiles.join(", ")}`);
  }
  if (latestStep) {
    lines.push(`Latest completed step: ${latestStep}`);
  }
  lines.push("</active_task_anchor>");

  return lines.length > 2 ? lines.join("\n") : "";
}
