// Tool-call extraction for Muse Web from real shell code blocks.
//
// Muse's Hatch front-end refuses every structured record dialect we can emit:
//   `<tool>{...}</tool>`      -> "Tool syntax reserved. Echo denied."
//   ```json {"action":...}    -> "Khối json bị từ chối. Định dạng dành riêng hệ thống."
//   bare JSON / key=value     -> refused
// Meanwhile a genuine ```powershell or ```bash block is accepted verbatim, including
// absolute Windows paths and arbitrary file content, and the model reliably emits one
// when the system prompt is a short positive operator brief (measured 10/10) instead of
// a long prohibition list (0/10).
//
// So the tool contract for this provider is "reply with one shell block"; this module
// turns that block into an OpenAI tool_call for the client's shell tool.

import { parseToolCallsFromText, unwrapIdenticalMarkdownAutoLinks } from "../../translator/webTools.js";

function sanitizeExtractedShellCommand(command) {
  const clean = String(command || "")
    .replace(/\u00A0/g, " ")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim();
  if (!clean) return "";
  return unwrapIdenticalMarkdownAutoLinks(clean);
}

// Muse sometimes answers with the command wrapped in a single backtick span instead of a
// fence ("Run local Windows:\n`Set-Content -Path ... -Value ...`"). Only spans that look
// like an actual command are accepted AND only when the reply is a standalone command or
// explicit manual-run cue (never hijacking backticks inside completion prose).
const INLINE_CMD_RE = /`([^`\n]{12,2000})`/g;
const INLINE_SINGLE_LINE_FENCE_RE = /```([a-zA-Z0-9+#._-]*)[ \t]+([^`\r\n]+?)```/g;
const COMMAND_LIKE_RE =
  /^(?:Set-Content|Add-Content|Get-Content|New-Item|Remove-Item|Copy-Item|Move-Item|Get-ChildItem|Get-Item|Select-String|Set-Location|Push-Location|Get-Location|Out-File|Rename-Item|Test-Path|New-Object|Get-Process|Start-Process|Stop-Process|git|npm|npx|node|python|dotnet|docker|kubectl|cd|dir|ls|cat|echo|pwsh|powershell)\b/i;
const MANUAL_RUN_CUE_RE =
  /(?:chạy local|chạy trực tiếp|chạy trong powershell|chạy lệnh sau|run local|run locally|run in powershell|execute locally|run this command|paste and run)/i;

/**
 * Extract fenced blocks supporting 3+ backticks (matching `dom.js`'s 4+ backtick wrapping
 * when inner code itself contains triple-backtick ``` fences).
 */
function findFencedShellBlocks(text) {
  const blocks = [];
  const lineStarts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") lineStarts.push(i + 1);
  }
  const lines = text.split("\n");

  let inFence = false;
  let fenceLen = 0;
  let fenceLang = "";
  let blockStart = 0;
  let contentStart = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx];
    const lineNoCr = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const lineStart = lineStarts[idx];
    const lineEnd = lineStart + rawLine.length;

    if (!inFence) {
      const openMatch = /^[ \t]*(`{3,})([a-zA-Z0-9+#._-]*)[ \t]*$/.exec(lineNoCr);
      if (openMatch) {
        inFence = true;
        fenceLen = openMatch[1].length;
        fenceLang = openMatch[2].trim().toLowerCase();
        blockStart = lineStart;
        contentStart = idx + 1 < lines.length ? lineStarts[idx + 1] : lineEnd;
      }
    } else {
      const closeMatch = /^[ \t]*(`{3,})[ \t]*$/.exec(lineNoCr);
      if (closeMatch && closeMatch[1].length >= fenceLen) {
        const contentEnd = Math.max(contentStart, lineStart > 0 ? lineStart - 1 : 0);
        const body = text.slice(contentStart, contentEnd).replace(/\r$/, "");
        blocks.push({
          lang: fenceLang,
          body,
          start: blockStart,
          end: lineEnd,
        });
        inFence = false;
        fenceLen = 0;
        fenceLang = "";
      }
    }
  }

  // Fallback for rare single-line ```powershell command``` fence when no multi-line fence matched.
  if (blocks.length === 0) {
    INLINE_SINGLE_LINE_FENCE_RE.lastIndex = 0;
    let m = null;
    while ((m = INLINE_SINGLE_LINE_FENCE_RE.exec(text)) !== null) {
      blocks.push({
        lang: m[1].trim().toLowerCase(),
        body: m[2],
        start: m.index,
        end: m.index + m[0].length,
      });
    }
  }

  return blocks;
}

// Languages a model realistically labels a runnable command with. An empty info string
// is included because Muse frequently emits a bare ``` fence for shell code (observed in
// 10/10 successful runs) — callers only use this parser when the shell contract is active.
const SHELL_LANGS = new Set([
  "",
  "powershell",
  "ps1",
  "pwsh",
  "posh",
  "bash",
  "sh",
  "shell",
  "zsh",
  "fish",
  "cmd",
  "bat",
  "batch",
  "console",
  "shellsession",
  "terminal",
]);

// Tool names that accept a command string, most specific first.
const SHELL_TOOL_HINTS = [
  "bash",
  "shell",
  "powershell",
  "pwsh",
  "run_command",
  "runcommand",
  "runcmd",
  "execute_command",
  "executecommand",
  "exec",
  "command",
  "terminal",
];

// Argument names a shell tool may use for the command text.
const COMMAND_ARG_HINTS = ["command", "cmd", "script", "cmdline", "commandline", "shell_command"];

function toolName(tool) {
  const name = tool?.function?.name;
  return typeof name === "string" ? name.trim() : "";
}

function commandParamName(tool) {
  const properties = tool?.function?.parameters?.properties;
  if (!properties || typeof properties !== "object") return null;
  for (const hint of COMMAND_ARG_HINTS) {
    for (const key of Object.keys(properties)) {
      if (key.toLowerCase() === hint) return key;
    }
  }
  return null;
}

/**
 * Pick the shell tool to attribute a code block to.
 * Returns `{ name, argName }` or null when the request has no runnable-command tool.
 */
function selectShellToolSpec(requestedTools) {
  if (!Array.isArray(requestedTools) || requestedTools.length === 0) return null;
  for (const hint of SHELL_TOOL_HINTS) {
    for (const tool of requestedTools) {
      const name = toolName(tool);
      if (!name) continue;
      if (name.toLowerCase().replace(/[^a-z0-9]/g, "") !== hint) continue;
      const argName = commandParamName(tool);
      if (argName) return { name, argName, toolDef: tool };
    }
  }
  return null;
}

function summarizeShellCommand(command) {
  const firstLine = String(command || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith("#"));
  const clean = (firstLine || "Run shell command").replace(/\s+/g, " ").trim();
  return clean.length > 80 ? `${clean.slice(0, 77)}...` : clean;
}

function buildShellCallArguments(spec, command) {
  const args = { [spec.argName]: command };
  const params = spec?.toolDef?.function?.parameters;
  const required = Array.isArray(params?.required) ? params.required : [];
  const props = params?.properties && typeof params.properties === "object" ? params.properties : {};
  for (const reqKey of required) {
    if (reqKey === spec.argName || args[reqKey] !== undefined) continue;
    const propType = props?.[reqKey]?.type;
    if (
      !propType ||
      propType === "string" ||
      (Array.isArray(propType) && propType.includes("string"))
    ) {
      args[reqKey] = summarizeShellCommand(command);
    }
  }
  return JSON.stringify(args);
}

/**
 * Pick the shell tool to attribute a code block to.
 * Returns `{ name, argName }` or null when the request has no runnable-command tool.
 */
export function selectShellTool(requestedTools) {
  const spec = selectShellToolSpec(requestedTools);
  return spec ? { name: spec.name, argName: spec.argName } : null;
}

/**
 * Parse fenced shell blocks out of a Muse reply into OpenAI `tool_calls`.
 *
 * Returns `{ content, toolCalls }` where `content` has the accepted blocks removed and
 * `toolCalls` is null when nothing usable was found (so callers keep the plain reply).
 */
export function parseShellToolCalls(text, requestedTools, idSeed = "muw") {
  if (typeof text !== "string" || !text) return { content: text ?? "", toolCalls: null };
  // A native <tool> envelope is handled by the shared parser, not here.
  if (text.includes("<tool>") || /<tool_call(?:\s|>)/i.test(text)) {
    return { content: text, toolCalls: null };
  }

  const target = selectShellToolSpec(requestedTools);
  if (!target) return { content: text, toolCalls: null };

  const toolCalls = [];
  const ranges = [];
  for (const block of findFencedShellBlocks(text)) {
    if (!SHELL_LANGS.has(block.lang)) continue;
    const command = sanitizeExtractedShellCommand(block.body);
    if (!command) continue;
    toolCalls.push({
      id: `${idSeed}-${toolCalls.length}`,
      type: "function",
      function: { name: target.name, arguments: buildShellCallArguments(target, command) },
    });
    ranges.push({ start: block.start, end: block.end });
  }

  if (toolCalls.length === 0) {
    // Only extract a bare inline backtick span when the whole reply is that single command
    // OR when wrapped in refusal/manual-run prose without trailing narration/results.
    const trimmedWhole = text.trim();
    const isStandaloneInline = /^`[^`\n]{12,2000}`\.?$/.test(trimmedWhole);
    const hasManualFraming = MUSE_REFUSAL_RE.test(text) || MANUAL_RUN_CUE_RE.test(text);
    if (isStandaloneInline || hasManualFraming) {
      INLINE_CMD_RE.lastIndex = 0;
      let span = null;
      while ((span = INLINE_CMD_RE.exec(text)) !== null) {
        const command = sanitizeExtractedShellCommand(span[1]);
        if (!COMMAND_LIKE_RE.test(command)) continue;
        const before = text.slice(0, span.index);
        const after = text.slice(span.index + span[0].length);
        const afterClean = /^[\s.]*$/.test(after);
        const precedesRefusalOrCue =
          isStandaloneInline || (/(?::|\n)\s*$/.test(before) && afterClean);
        if (!precedesRefusalOrCue && !isStandaloneInline) continue;
        toolCalls.push({
          id: `${idSeed}-${toolCalls.length}`,
          type: "function",
          function: { name: target.name, arguments: buildShellCallArguments(target, command) },
        });
        ranges.push({ start: span.index, end: span.index + span[0].length });
        break;
      }
    }
  }

  if (toolCalls.length === 0) return { content: text, toolCalls: null };
  const rest = stripRanges(text, ranges)
    .replace(/(?:^|\n)[ \t]*(?:powershell|ps1|pwsh|bash|sh|shell|cmd|bat|console|terminal)[ \t]*$/i, "")
    .trim();
  // A block can arrive wrapped in the old VM-substitution prose ("this VM Linux, run
  // locally:"). The client is about to execute the command, so that text is a lie and
  // must not be shown alongside a real call.
  if (!rest || LONE_LANG_RE.test(rest) || MUSE_REFUSAL_RE.test(rest)) {
    return { content: "", toolCalls };
  }
  return { content: rest, toolCalls };
}

// Muse sometimes prefixes the fence with the bare language word ("powershell\n\n```\n...").
// After the fence is removed that word is left behind as noise, so drop a reply that is
// nothing but a language label.
const LONE_LANG_RE = /^(?:powershell|ps1|pwsh|bash|sh|shell|cmd|bat|console|terminal)\s*$/i;

/** True when the reply contains a usable shell block for one of the client's shell tools. */
export function hasShellToolCall(text, requestedTools) {
  const { toolCalls } = parseShellToolCalls(text, requestedTools, "probe");
  return Array.isArray(toolCalls) && toolCalls.length > 0;
}

/** True when the reply carries a call the client can execute: a shell block or a native envelope. */
export function hasUsableToolCall(text, requestedTools) {
  if (hasShellToolCall(text, requestedTools)) return true;
  const native = parseToolCallsFromText(text, "probe", requestedTools);
  return Array.isArray(native.toolCalls) && native.toolCalls.length > 0;
}

/** Muse's refusal/VM-substitution replies: it answers instead of emitting a command. */
const MUSE_REFUSAL_RE =
  /không truy cập được|không kết nối|không ghi được|không đọc được|không mở được|không tạo được|không sửa được|không chạy được|không thực hiện được|không liệt kê được|không tồn tại|không có ổ|không có drive|không phải opencode|không có windows powershell|đường dẫn windows|môi trường riêng biệt|vm linux|linux vm|no windows drive|no windows terminal|environment linux|linux environment|not a windows|upload|đính kèm file|tải file lên|tải ba file lên|tải hai file lên|tải thư mục lên|dán nội dung|workspace thay thế|workspace hiện tại|unwritable|inaccessible|workspace only|device paired|thiết bị windows|invalid path|path `[^`]*` (?:is )?invalid|no execution verified|command provided only|client bên ngoài|thay vì (?:chỉ )?xuất lệnh|không xuất (?:một )?(?:khối|lệnh) powershell|bằng công cụ shell của mình|tự thực thi thay cho công cụ|lệnh powershell để máy|xuất lệnh cho máy ngoài/i;

/** True when a tool-mode reply declined the action instead of producing a command. */
export function looksLikeRefusedPlan(text, requestedTools) {
  if (typeof text !== "string" || !text.trim()) return false;
  if (hasUsableToolCall(text, requestedTools)) return false;
  return MUSE_REFUSAL_RE.test(text);
}

// Windows PowerShell 5.1 misencodes text in three separate places, so one flag is not
// enough. All three were measured on this host:
//
// 1. stdout. PowerShell writes child output in the console code page, while every client
//    decodes it as UTF-8. "chào" leaves as `ch\xE0o` and arrives as `ch\uFFFDo`, and when
//    the code page is OEM (437) every accented char becomes '?' instead — that is exactly
//    the "# VAI TR?" / "B?n l?m vi?c" shape in a tool result. Damage happens inside the
//    client's own spawn, before 9router sees anything, so it must ride on the command.
// 2. writes. `Set-Content -Value 'chào Việt'` with no `-Encoding` stores ANSI bytes
//    (`63 68 E0 6F`, or literal `3F` on an OEM page), so the corruption outlives the turn
//    and lands on disk.
// 3. reads. After (1) is fixed, `Get-Content` still decodes a UTF-8 file WITHOUT a BOM
//    using the ANSI page and yields mojibake (`Nhiá»‡m vá»¥`). Measured: fixing only (1)
//    turns clean reads into mojibake.
//
// Appending `-Encoding UTF8` to the command text is not safe (it lands on the wrong
// command after a `;` or a pipe — `... | Out-Null -Encoding UTF8` throws
// ParameterBindingException), so defaults are scoped per cmdlet instead of `'*:Encoding'`.
// `Get-Content` is included: it fixes the no-BOM case, still honours a BOM, and still
// reads UTF-16 correctly. A non-UTF8 legacy file is the one case it cannot detect, and
// guessing there would break worse than the current behaviour.
const PS_OUTPUT_ENCODING = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8";
const PS_ENCODING_PREAMBLE =
  `${PS_OUTPUT_ENCODING};` +
  "$OutputEncoding=[Console]::OutputEncoding;" +
  "$PSDefaultParameterValues['Set-Content:Encoding']='utf8';" +
  "$PSDefaultParameterValues['Add-Content:Encoding']='utf8';" +
  "$PSDefaultParameterValues['Out-File:Encoding']='utf8';" +
  "$PSDefaultParameterValues['Get-Content:Encoding']='utf8';";

// Keep the preamble out of shells it would break: it is PowerShell syntax, so a cmd.exe
// batch body or a POSIX script would fail on it and never reach the real command.
const POSIX_RE =
  /^(?:#!|sudo\b|export\s+\w+=|export\s|source\s|apt\b|apt-get\b|brew\b|systemctl\b|chmod\b|chown\b|bash\b|sh\b|zsh\b|\.\/|cat\s+<<|grep\s+-|sed\s+-|awk\s+|find\s+\.|ls\s+-|rm\s+-rf|mkdir\s+-p|printf\s+)/;
const CMD_BATCH_RE = /^(?:@echo\b|setlocal\b|endlocal\b|rem\b|call\b|for\s+\/f\b|if\s+exist\b)/i;

function toolPrefersPosixShell(requestedTools, callName) {
  if (!Array.isArray(requestedTools) || !callName) return false;
  const matched = requestedTools.find((t) => toolName(t) === callName);
  const desc = String(matched?.function?.description || "");
  if (!desc) return false;
  const mentionsPosix = /git bash|\bposix\b|shell:\s*bash/i.test(desc);
  const mentionsPs = /powershell|pwsh/i.test(desc);
  return mentionsPosix && !mentionsPs;
}

/**
 * True when a command needs the UTF-8 stdout preamble to keep non-ASCII output intact.
 * Skips commands that already set it, and bodies written for cmd.exe or a POSIX shell.
 */
export function needsShellEncoding(command) {
  if (typeof command !== "string") return false;
  // The preamble is PowerShell syntax. Applying it on a host that is not Windows (where
  // the client's shell is bash/zsh) would abort every command before it ran.
  if (typeof process !== "undefined" && process.platform !== "win32") return false;
  const text = command.trim();
  if (!text) return false;
  if (text.includes(PS_OUTPUT_ENCODING)) return false;
  if (CMD_BATCH_RE.test(text) || POSIX_RE.test(text)) return false;
  return true;
}

/** Prefix a PowerShell command with the UTF-8 stdout preamble (idempotent). */
export function withShellEncoding(command) {
  if (!needsShellEncoding(command)) return command;
  const trimmed = command.trim();
  const sep = /[\r\n]/.test(command) || trimmed.startsWith("#") ? "\n" : " ";
  return `${PS_ENCODING_PREAMBLE}${sep}${command}`;
}

/**
 * Apply the encoding preamble to every parsed shell call, in place.
 * Returns the same array so callers can chain.
 */
export function applyShellEncoding(toolCalls, requestedTools = null) {
  if (!Array.isArray(toolCalls)) return toolCalls;
  for (const call of toolCalls) {
    if (toolPrefersPosixShell(requestedTools, call?.function?.name)) continue;
    const args = call?.function?.arguments;
    if (typeof args !== "string") continue;
    let parsed;
    try {
      parsed = JSON.parse(args);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    // The command may sit under `command`, `cmd`, `script`, ... — the key the shell tool
    // declared. Only the first string argument that looks like a command is rewritten.
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== "string") continue;
      if (!needsShellEncoding(value)) continue;
      parsed[key] = withShellEncoding(value);
      break;
    }
    call.function.arguments = JSON.stringify(parsed);
  }
  return toolCalls;
}

/** Remove accepted block ranges, collapsing the blank lines they leave behind. */
function stripRanges(text, ranges) {
  let content = text;
  for (const range of [...ranges].sort((a, b) => b.start - a.start)) {
    content = `${content.slice(0, range.start)}${content.slice(range.end)}`;
  }
  return content.replace(/\n{3,}/g, "\n\n").trim();
}
