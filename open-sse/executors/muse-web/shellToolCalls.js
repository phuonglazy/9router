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

import { parseToolCallsFromText } from "../../translator/webTools.js";

const FENCE_RE = /```([a-zA-Z0-9+#._-]*)[ \t]*\r?\n([\s\S]*?)```/g;

// Muse sometimes answers with the command wrapped in a single backtick span instead of a
// fence ("Run local Windows:\n`Set-Content -Path ... -Value ...`"). Only spans that look
// like an actual command are accepted, so prose like `I:\tmp` stays prose.
const INLINE_CMD_RE = /`([^`\n]{12,2000})`/g;
const COMMAND_LIKE_RE =
  /^(?:Set-Content|Add-Content|Get-Content|New-Item|Remove-Item|Copy-Item|Move-Item|Get-ChildItem|Get-Item|Select-String|Set-Location|Push-Location|Get-Location|Out-File|Rename-Item|Test-Path|New-Object|Get-Process|Start-Process|Stop-Process|git|npm|npx|node|python|dotnet|docker|kubectl|cd|dir|ls|cat|echo|pwsh|powershell)\b/i;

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
export function selectShellTool(requestedTools) {
  if (!Array.isArray(requestedTools) || requestedTools.length === 0) return null;
  for (const hint of SHELL_TOOL_HINTS) {
    for (const tool of requestedTools) {
      const name = toolName(tool);
      if (!name) continue;
      if (name.toLowerCase().replace(/[^a-z0-9]/g, "") !== hint) continue;
      const argName = commandParamName(tool);
      if (argName) return { name, argName };
    }
  }
  return null;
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

  const target = selectShellTool(requestedTools);
  if (!target) return { content: text, toolCalls: null };

  const toolCalls = [];
  const ranges = [];
  FENCE_RE.lastIndex = 0;
  let match = null;
  while ((match = FENCE_RE.exec(text)) !== null) {
    const lang = match[1].trim().toLowerCase();
    if (!SHELL_LANGS.has(lang)) continue;
    const command = match[2].trim();
    if (!command) continue;
    toolCalls.push({
      id: `${idSeed}-${toolCalls.length}`,
      type: "function",
      function: { name: target.name, arguments: JSON.stringify({ [target.argName]: command }) },
    });
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }

  if (toolCalls.length === 0) {
    // Fall back to a single-backtick command span before giving up.
    INLINE_CMD_RE.lastIndex = 0;
    let span = null;
    while ((span = INLINE_CMD_RE.exec(text)) !== null) {
      const command = span[1].trim();
      if (!COMMAND_LIKE_RE.test(command)) continue;
      toolCalls.push({
        id: `${idSeed}-${toolCalls.length}`,
        type: "function",
        function: { name: target.name, arguments: JSON.stringify({ [target.argName]: command }) },
      });
      ranges.push({ start: span.index, end: span.index + span[0].length });
      break;
    }
  }

  if (toolCalls.length === 0) return { content: text, toolCalls: null };
  const rest = stripRanges(text, ranges);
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
  /không truy cập được|không kết nối|không ghi được|không đọc được|không mở được|không tạo được|không sửa được|không chạy được|không thực hiện được|không liệt kê được|không tồn tại|không có ổ|không có drive|không phải opencode|không có windows powershell|đường dẫn windows|môi trường riêng biệt|vm linux|linux vm|no windows drive|no windows terminal|environment linux|linux environment|not a windows|upload|đính kèm file|tải file lên|tải thư mục lên|dán nội dung|workspace thay thế|unwritable|inaccessible|workspace only|device paired|thiết bị windows|invalid path|path `[^`]*` (?:is )?invalid|no execution verified|command provided only/i;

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
  /^(?:#!|sudo\b|export\s|source\s|apt\b|apt-get\b|brew\b|systemctl\b|chmod\b|chown\b|bash\b|sh\b|zsh\b|\.\/)/;
const CMD_BATCH_RE = /^(?:@echo\b|setlocal\b|endlocal\b|rem\b|call\b|for\s+\/f\b|if\s+exist\b)/i;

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
  return `${PS_ENCODING_PREAMBLE} ${command}`;
}

/**
 * Apply the encoding preamble to every parsed shell call, in place.
 * Returns the same array so callers can chain.
 */
export function applyShellEncoding(toolCalls) {
  if (!Array.isArray(toolCalls)) return toolCalls;
  for (const call of toolCalls) {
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
