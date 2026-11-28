// Pure helpers for the Provider "API Example & Prompt Tester" card:
// - API key masking for safe on-screen display
// - Multi-shell cURL snippet builder (Bash, Windows PowerShell, Windows CMD)
// - Real-time OpenAI-compatible SSE stream consumer (`text/event-stream`)

/**
 * Mask an API key for on-screen display while keeping its prefix/suffix recognizable.
 */
export function maskApiKey(key) {
  if (!key || typeof key !== "string") return "";
  const trimmed = key.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 12) {
    return `${trimmed.slice(0, 4)}••••`;
  }
  return `${trimmed.slice(0, 8)}${"•".repeat(12)}${trimmed.slice(-4)}`;
}

/**
 * Build the `/v1/chat/completions` JSON payload from current history + prompt + optional multimodal attachments.
 */
export function buildChatRequestPayload({
  model = "",
  messages = [],
  prompt = "",
  attachments = [],
  stream = true,
} = {}) {
  const effectiveMessages = [];
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (!msg || typeof msg.role !== "string") continue;
      if (typeof msg.content === "string" && msg.content.trim()) {
        effectiveMessages.push({ role: msg.role, content: msg.content });
      } else if (Array.isArray(msg.content) && msg.content.length > 0) {
        effectiveMessages.push({ role: msg.role, content: msg.content });
      }
    }
  }
  const trimmedPrompt = typeof prompt === "string" ? prompt.trim() : "";
  const validAttachments = Array.isArray(attachments)
    ? attachments.filter((a) => a && typeof a.dataUrl === "string" && a.dataUrl.trim())
    : [];

  if (validAttachments.length > 0) {
    const contentParts = [];
    if (trimmedPrompt) {
      contentParts.push({ type: "text", text: trimmedPrompt });
    }
    for (const att of validAttachments) {
      const mime = String(att.mimeType || "").trim().toLowerCase();
      if (mime.startsWith("image/")) {
        contentParts.push({ type: "image_url", image_url: { url: att.dataUrl } });
      } else if (mime.startsWith("video/")) {
        contentParts.push({ type: "video_url", video_url: { url: att.dataUrl } });
      } else if (mime.startsWith("audio/")) {
        contentParts.push({ type: "audio_url", audio_url: { url: att.dataUrl } });
      } else {
        contentParts.push({
          type: "file",
          file: {
            filename: att.name || "attachment",
            file_data: att.dataUrl,
          },
        });
      }
    }
    effectiveMessages.push({ role: "user", content: contentParts });
  } else if (trimmedPrompt) {
    effectiveMessages.push({ role: "user", content: trimmedPrompt });
  } else if (effectiveMessages.length === 0) {
    effectiveMessages.push({ role: "user", content: "Hello!" });
  }

  return {
    model: String(model || ""),
    messages: effectiveMessages,
    stream: Boolean(stream),
  };
}

function abbreviateLongDataUris(value) {
  if (typeof value === "string") {
    const match = /^data:([^;,]+)(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(value);
    if (match && match[2].length > 120) {
      return `data:${match[1]};base64,<BASE64_DATA>`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(abbreviateLongDataUris);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = abbreviateLongDataUris(v);
    }
    return out;
  }
  return value;
}

/**
 * Build a ready-to-run cURL snippet in one of three shell formats:
 * - "bash": POSIX cURL with single-quote escaping
 * - "powershell": UTF-8 safe PowerShell variable piped to `curl.exe --data-binary "@-"`
 * - "cmd": Windows `cmd.exe` with `curl.exe` and double-quote / percent escaping
 */
export function buildChatCurlSnippet({
  format = "bash",
  baseUrl = "http://localhost:20128",
  apiKey = "",
  maskKey = false,
  payload,
  connectionId = "",
  sessionId = "",
} = {}) {
  const rawKey = typeof apiKey === "string" ? apiKey.trim() : "";
  const effectiveKey = rawKey ? (maskKey ? maskApiKey(rawKey) : rawKey) : "YOUR_API_KEY";
  const cleanBase = String(baseUrl || "http://localhost:20128").replace(/\/+$/, "");
  const url = `${cleanBase}/v1/chat/completions`;
  const rawPayload =
    payload && typeof payload === "object"
      ? payload
      : buildChatRequestPayload({ model: "", prompt: "Hello!", stream: true });
  const safePayload = abbreviateLongDataUris(rawPayload);
  const isStream = Boolean(safePayload.stream);
  const connHeader = String(connectionId || "").trim();
  const sessHeader = String(sessionId || "").trim();

  if (format === "powershell") {
    const jsonCompact = JSON.stringify(safePayload);
    const psBody = jsonCompact.replace(/'/g, "''");
    const curlLines = [
      `$body | curl.exe${isStream ? " -N" : ""} -X POST "${url}" \``,
      `  -H "Content-Type: application/json; charset=utf-8" \``,
      `  -H "Authorization: Bearer ${effectiveKey}" \``,
    ];
    if (connHeader) {
      curlLines.push(`  -H "x-connection-id: ${connHeader}" \``);
    }
    if (sessHeader) {
      curlLines.push(`  -H "x-session-id: ${sessHeader}" \``);
    }
    curlLines.push('  --data-binary "@-"');
    return [
      "$utf8 = [System.Text.UTF8Encoding]::new($false)",
      "$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = $utf8",
      `$body = '${psBody}'`,
      ...curlLines,
    ].join("\n");
  }

  if (format === "cmd") {
    const jsonCompact = JSON.stringify(safePayload);
    const cmdBody = jsonCompact
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/%/g, "%%");
    const parts = [
      `curl.exe${isStream ? " -N" : ""} -X POST "${url}"`,
      `-H "Content-Type: application/json"`,
      `-H "Authorization: Bearer ${effectiveKey}"`,
    ];
    if (connHeader) {
      parts.push(`-H "x-connection-id: ${connHeader}"`);
    }
    if (sessHeader) {
      parts.push(`-H "x-session-id: ${sessHeader}"`);
    }
    parts.push(`-d "${cmdBody}"`);
    return parts.join(" ^\n  ");
  }

  // Default: "bash"
  const jsonPretty = JSON.stringify(safePayload, null, 2);
  const posixBody = jsonPretty.replace(/'/g, "'\"'\"'");
  const lines = [
    `curl${isStream ? " -N" : ""} -X POST "${url}"`,
    `-H "Content-Type: application/json"`,
    `-H "Authorization: Bearer ${effectiveKey}"`,
  ];
  if (connHeader) {
    lines.push(`-H "x-connection-id: ${connHeader}"`);
  }
  if (sessHeader) {
    lines.push(`-H "x-session-id: ${sessHeader}"`);
  }
  lines.push(`-d '${posixBody}'`);
  return lines.join(" \\\n  ");
}

/**
 * Parse a single line from an OpenAI-compatible SSE stream.
 */
export function parseChatSseLine(rawLine) {
  if (typeof rawLine !== "string") return null;
  const line = rawLine.trim();
  if (!line || line.startsWith(":")) return null;
  if (!line.startsWith("data:")) return null;

  const dataStr = line.slice(5).trim();
  if (!dataStr) return null;
  if (dataStr === "[DONE]") {
    return { done: true };
  }

  try {
    const chunk = JSON.parse(dataStr);
    if (chunk?.error) {
      const errMsg =
        chunk.error?.message ||
        (typeof chunk.error === "string" ? chunk.error : JSON.stringify(chunk.error));
      return { error: errMsg, chunk };
    }
    const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : null;
    const delta = choice?.delta || choice?.message || {};
    const content = typeof delta?.content === "string" ? delta.content : "";
    const reasoning =
      typeof delta?.reasoning_content === "string"
        ? delta.reasoning_content
        : typeof delta?.reasoning === "string"
          ? delta.reasoning
          : "";
    const toolCalls = Array.isArray(delta?.tool_calls) ? delta.tool_calls : [];
    const finishReason = choice?.finish_reason || null;

    return {
      done: false,
      chunk,
      model: typeof chunk?.model === "string" ? chunk.model : null,
      usage: chunk?.usage || null,
      content,
      reasoning,
      toolCalls,
      finishReason,
    };
  } catch {
    return null;
  }
}

function mergeToolCalls(target, incomingList) {
  for (const tc of incomingList) {
    if (!tc || typeof tc !== "object") continue;
    const idx = Number.isInteger(tc.index) ? tc.index : target.length;
    if (!target[idx]) {
      target[idx] = {
        id: tc.id || `call_${idx}`,
        type: tc.type || "function",
        function: {
          name: tc.function?.name || "",
          arguments: tc.function?.arguments || "",
        },
      };
    } else {
      if (tc.id) target[idx].id = tc.id;
      if (tc.type) target[idx].type = tc.type;
      if (tc.function?.name) target[idx].function.name += tc.function.name;
      if (tc.function?.arguments) target[idx].function.arguments += tc.function.arguments;
    }
  }
}

/**
 * Consume a `ReadableStream` of `text/event-stream` bytes from `/v1/chat/completions`.
 */
export async function consumeChatSseStream(
  stream,
  { onUpdate, signal, startedAt = Date.now() } = {}
) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let reasoning = "";
  let model = null;
  let usage = null;
  let finishReason = null;
  let ttftMs = null;
  let error = null;
  const toolCalls = [];
  const rawChunks = [];

  const processLine = (line) => {
    const parsed = parseChatSseLine(line);
    if (!parsed) return false;
    if (parsed.done) return true;
    if (parsed.chunk) rawChunks.push(parsed.chunk);
    if (parsed.error) {
      error = parsed.error;
      return false;
    }
    if (parsed.model) model = parsed.model;
    if (parsed.usage) usage = parsed.usage;
    if (parsed.finishReason) finishReason = parsed.finishReason;
    if (parsed.content || parsed.reasoning || parsed.toolCalls?.length) {
      if (ttftMs === null) {
        ttftMs = Math.max(0, Date.now() - startedAt);
      }
    }
    if (parsed.content) content += parsed.content;
    if (parsed.reasoning) reasoning += parsed.reasoning;
    if (parsed.toolCalls?.length) {
      mergeToolCalls(toolCalls, parsed.toolCalls);
    }
    if (typeof onUpdate === "function") {
      onUpdate({
        content,
        reasoning,
        model,
        usage,
        toolCalls: toolCalls.filter(Boolean),
        finishReason,
        ttftMs,
        error,
      });
    }
    return false;
  };

  try {
    while (true) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      let shouldStop = false;
      for (const line of lines) {
        if (processLine(line)) {
          shouldStop = true;
          break;
        }
      }
      if (shouldStop) break;
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const line of buffer.split(/\r?\n/)) {
        if (processLine(line)) break;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  return {
    content,
    reasoning,
    model,
    usage,
    toolCalls: toolCalls.filter(Boolean),
    finishReason,
    rawChunks,
    ttftMs,
    error,
  };
}
