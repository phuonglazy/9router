import { describe, it, expect } from "vitest";
import {
  parseShellToolCalls,
  selectShellTool,
  hasShellToolCall,
  hasUsableToolCall,
  looksLikeRefusedPlan,
  needsShellEncoding,
  withShellEncoding,
  applyShellEncoding,
} from "../../open-sse/executors/muse-web/shellToolCalls.js";
import {
  buildMuseToolPrompt,
  MUSE_HATCH_TOOL_GUARD,
} from "../../open-sse/executors/muse-web/prompt.js";

const bashTool = {
  type: "function",
  function: {
    name: "bash",
    description: "Run a PowerShell command.",
    parameters: { type: "object", properties: { command: { type: "string" } } },
  },
};

const readTool = {
  type: "function",
  function: {
    name: "read_file",
    description: "Read a file.",
    parameters: { type: "object", properties: { path: { type: "string" } } },
  },
};

const tools = [bashTool, readTool];

describe("muse-web shell tool protocol", () => {
  describe("selectShellTool", () => {
    it("finds a shell tool by name and reports the command parameter", () => {
      expect(selectShellTool(tools)).toEqual({ name: "bash", argName: "command" });
    });

    it("returns null when the request has no runnable-command tool", () => {
      expect(selectShellTool([readTool])).toBeNull();
      expect(selectShellTool([])).toBeNull();
      expect(selectShellTool(undefined)).toBeNull();
    });

    it("requires the tool to actually declare a command-style parameter", () => {
      const noParam = { type: "function", function: { name: "bash", parameters: { type: "object", properties: {} } } };
      expect(selectShellTool([noParam])).toBeNull();
    });
  });

  describe("parseShellToolCalls", () => {
    it("turns a ```powershell block into one tool_call for the shell tool", () => {
      const reply = "```powershell\nSet-Content -Path 'C:\\a.txt' -Value 'hi'\n```";
      const { toolCalls } = parseShellToolCalls(reply, tools, "muw");
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].type).toBe("function");
      expect(toolCalls[0].function.name).toBe("bash");
      expect(JSON.parse(toolCalls[0].function.arguments)).toEqual({
        command: "Set-Content -Path 'C:\\a.txt' -Value 'hi'",
      });
    });

    it("accepts the bare ``` fence Muse usually emits and drops the stray language word", () => {
      const reply = "powershell\n\n```\nGet-Content 'C:\\a.txt'\n```";
      const { toolCalls, content } = parseShellToolCalls(reply, tools, "muw");
      expect(toolCalls).toHaveLength(1);
      expect(JSON.parse(toolCalls[0].function.arguments).command).toBe("Get-Content 'C:\\a.txt'");
      expect(content).toBe("");
    });

    it("keeps surrounding prose out of the command", () => {
      const reply = "Đây là lệnh phù hợp:\n\n```powershell\ngit status --short\n```\n\nChạy xong báo tôi.";
      const { toolCalls, content } = parseShellToolCalls(reply, tools, "muw");
      expect(toolCalls[0].function.arguments).toBe(JSON.stringify({ command: "git status --short" }));
      expect(content).toContain("Đây là lệnh phù hợp");
      expect(content).toContain("Chạy xong báo tôi");
      expect(content).not.toContain("git status");
    });

    it("drops hallucinated VM-refusal prose when it still supplied the command", () => {
      const reply =
        "File inaccessible here. Location Windows desktop, this VM Linux. Run locally in PowerShell:\n\n" +
        "```powershell\nGet-Content 'C:\\a.txt'\n```";
      const { toolCalls, content } = parseShellToolCalls(reply, tools, "muw");
      expect(toolCalls).toHaveLength(1);
      expect(content).toBe("");
    });

    it("accepts a single-backtick command span when no fence was used", () => {
      const reply =
        "Lệnh PowerShell cung cấp. Chạy local Windows:\n" +
        '`Set-Content -Path "C:\\a.txt" -Value "hi"`';
      const { toolCalls } = parseShellToolCalls(reply, tools, "muw");
      expect(toolCalls).toHaveLength(1);
      expect(JSON.parse(toolCalls[0].function.arguments).command).toBe(
        'Set-Content -Path "C:\\a.txt" -Value "hi"'
      );
    });

    it("does not mistake a padded path or identifier for a command", () => {
      const reply = "Path `I:\\tmp\\x` is not accessible and `buildMuseToolPrompt` is a function.";
      expect(parseShellToolCalls(reply, tools, "muw").toolCalls).toBeNull();
    });

    it("emits one call per block for multi-step work", () => {
      const reply = "```powershell\nNew-Item -ItemType Directory -Force I:\\tmp\\x\n```\n```powershell\nSet-Content I:\\tmp\\x\\a.txt -Value abc\n```";
      const { toolCalls } = parseShellToolCalls(reply, tools, "muw");
      expect(toolCalls).toHaveLength(2);
      expect(toolCalls.map((c) => JSON.parse(c.function.arguments).command)).toEqual([
        "New-Item -ItemType Directory -Force I:\\tmp\\x",
        "Set-Content I:\\tmp\\x\\a.txt -Value abc",
      ]);
      expect(toolCalls[0].id).not.toBe(toolCalls[1].id);
    });

    it("ignores fences in languages that are not runnable commands", () => {
      const reply = "```json\n{\"a\":1}\n```\n```markdown\nnot a command\n```";
      expect(parseShellToolCalls(reply, tools, "muw").toolCalls).toBeNull();
    });

    it("returns null when no shell tool was requested", () => {
      const reply = "```powershell\nGet-ChildItem\n```";
      expect(parseShellToolCalls(reply, [readTool], "muw").toolCalls).toBeNull();
    });

    it("defers to the native <tool> envelope instead of double-parsing", () => {
      const reply = '<tool>{"name":"read_file","arguments":{"path":"a.js"}}</tool>';
      expect(parseShellToolCalls(reply, tools, "muw").toolCalls).toBeNull();
    });

    it("does not treat an empty fence as a command", () => {
      expect(parseShellToolCalls("```powershell\n\n```", tools, "muw").toolCalls).toBeNull();
    });

    it("preserves the exact command text including quotes, backslashes and newlines", () => {
      const command = "Set-Content -Path 'C:\\Users\\ADMIN\\Desktop\\a.txt' -Value \"line1 `n line2\"";
      const { toolCalls } = parseShellToolCalls("```powershell\n" + command + "\n```", tools, "muw");
      expect(JSON.parse(toolCalls[0].function.arguments).command).toBe(command);
    });
  });

  describe("predicates", () => {
    it("hasShellToolCall reports a usable block", () => {
      expect(hasShellToolCall("```bash\nls\n```", tools)).toBe(true);
      expect(hasShellToolCall("no command here", tools)).toBe(false);
    });

    it("hasUsableToolCall also accepts a native <tool> envelope", () => {
      expect(hasUsableToolCall('<tool>{"name":"read_file","arguments":{"path":"a.js"}}</tool>', tools)).toBe(true);
      expect(hasUsableToolCall("```powershell\nls\n```", tools)).toBe(true);
      expect(hasUsableToolCall("just talking", tools)).toBe(false);
    });

    it("looksLikeRefusedPlan recognises Muse substituting its own Linux VM", () => {
      expect(looksLikeRefusedPlan("VM Linux, không có ổ `I:\\`. Tải repo lên.", tools)).toBe(true);
      expect(looksLikeRefusedPlan("`C:\\a.txt` inaccessible. Upload file here.", tools)).toBe(true);
      expect(looksLikeRefusedPlan("```powershell\nGet-ChildItem\n```", tools)).toBe(false);
      expect(looksLikeRefusedPlan("", tools)).toBe(false);
    });
  });

  describe("buildMuseToolPrompt", () => {
    const messages = [
      { role: "system", content: "You are opencode on Windows." },
      { role: "user", content: "Tạo file C:\\Users\\ADMIN\\Desktop\\a.txt chứa 'hello'." },
    ];

    it("never emits the blocked structured dialects", () => {
      const prompt = buildMuseToolPrompt(messages, { requestedTools: tools });
      expect(prompt).not.toContain("<tool>");
      expect(prompt).not.toContain("```json");
      expect(prompt).not.toContain("tool_calls");
    });

    it("asks for a powershell block and names the client shell tool", () => {
      const prompt = buildMuseToolPrompt(messages, { requestedTools: tools });
      expect(prompt).toContain("powershell");
      expect(prompt).toContain("`bash` tool");
      expect(prompt).toContain(MUSE_HATCH_TOOL_GUARD);
    });

    it("frames the current turn as a shell task so Muse does not substitute its own VM", () => {
      const prompt = buildMuseToolPrompt(messages, { requestedTools: tools });
      expect(prompt).toContain("Nhiệm vụ shell:");
      expect(prompt).toContain("Trả về một lệnh PowerShell.");
    });

    it("leaves the user turn untouched when there is no shell tool", () => {
      const prompt = buildMuseToolPrompt(
        [{ role: "user", content: "Giải thích đoạn code này." }],
        { requestedTools: [readTool] }
      );
      expect(prompt).not.toContain("Nhiệm vụ shell:");
      expect(prompt).toContain("Giải thích đoạn code này.");
    });

    it("frames the continuation turn after a tool result", () => {
      const prompt = buildMuseToolPrompt(
        [
          { role: "user", content: "Đọc a.txt" },
          { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "c1", content: "OK" },
        ],
        { requestedTools: tools }
      );
      expect(prompt).toContain("one ```powershell block");
      expect(prompt).not.toContain("cloud VM");
    });
  });

  describe("Windows PowerShell output encoding", () => {
    // Windows PowerShell 5.1 emits stdout in the console code page (1258 = ANSI
    // Vietnamese here), while clients decode a child process as UTF-8, so "chào"
    // arrives as "ch\uFFFDo" and the byte is unrecoverable. The preamble must ride on
    // the command itself because the loss happens during the client's own spawn.
    it("prefixes a PowerShell command so non-ASCII output survives", () => {
      const out = withShellEncoding("Get-Content -Path 'I:\\tmp\\vi.txt' -Raw");
      expect(out.startsWith("[Console]::OutputEncoding=[System.Text.Encoding]::UTF8")).toBe(true);
      expect(out.endsWith("Get-Content -Path 'I:\\tmp\\vi.txt' -Raw")).toBe(true);
    });

    it("also forces the write cmdlets to UTF-8 so content is not stored as ANSI", () => {
      // "Set-Content -Value 'chào' " with no -Encoding stores `63 68 E0 6F` on disk.
      const out = withShellEncoding("Set-Content -Path 'I:\\tmp\\vi.txt' -Value 'chào Việt'");
      expect(out).toContain("$PSDefaultParameterValues['Set-Content:Encoding']='utf8'");
      expect(out).toContain("$PSDefaultParameterValues['Add-Content:Encoding']='utf8'");
      expect(out).toContain("$PSDefaultParameterValues['Out-File:Encoding']='utf8'");
      // Never the wildcard form: it changes how Get-Content decodes legacy ANSI files.
      expect(out).not.toContain("'*:Encoding'");
      expect(out.endsWith("Set-Content -Path 'I:\\tmp\\vi.txt' -Value 'chào Việt'")).toBe(true);
    });

    it("forces Get-Content to UTF-8 so a no-BOM file is not read as ANSI mojibake", () => {
      // With only the stdout fix, Get-Content decoded a UTF-8 no-BOM file as ANSI and
      // produced "Nhiệm" -> "Nhiá»‡m". The read default is what prevents that.
      const out = withShellEncoding("Get-Content -Path 'I:\\tmp\\agent.md' -Raw");
      expect(out).toContain("$PSDefaultParameterValues['Get-Content:Encoding']='utf8'");
    });

    it("is idempotent and skips commands that already set the encoding", () => {
      const once = withShellEncoding("Get-Content 'a.txt'");
      expect(withShellEncoding(once)).toBe(once);
      expect(needsShellEncoding(once)).toBe(false);
    });

    it("leaves cmd.exe batch bodies and POSIX scripts alone", () => {
      expect(needsShellEncoding("@echo off\ntype a.txt")).toBe(false);
      expect(needsShellEncoding("#!/bin/sh\ncat a.txt")).toBe(false);
      expect(needsShellEncoding("sudo apt-get install foo")).toBe(false);
      expect(withShellEncoding("@echo off\ntype a.txt")).toBe("@echo off\ntype a.txt");
    });

    it("ignores empty and non-string commands", () => {
      expect(needsShellEncoding("")).toBe(false);
      expect(needsShellEncoding("   ")).toBe(false);
      expect(needsShellEncoding(undefined)).toBe(false);
      expect(withShellEncoding("  ")).toBe("  ");
    });

    it("rewrites the command argument of a parsed call and keeps the rest intact", () => {
      const calls = [
        {
          id: "a-0",
          type: "function",
          function: { name: "bash", arguments: JSON.stringify({ command: "Get-Content 'a.txt' -Raw" }) },
        },
      ];
      applyShellEncoding(calls);
      const args = JSON.parse(calls[0].function.arguments);
      expect(args.command.startsWith("[Console]::OutputEncoding=")).toBe(true);
      expect(args.command).toContain("Get-Content 'a.txt' -Raw");
    });

    it("does not touch calls whose arguments are not JSON or have no string command", () => {
      const bad = [{ id: "x", type: "function", function: { name: "bash", arguments: "not json" } }];
      expect(() => applyShellEncoding(bad)).not.toThrow();
      expect(bad[0].function.arguments).toBe("not json");
      const noString = [
        { id: "y", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: 1 }) } },
      ];
      applyShellEncoding(noString);
      expect(JSON.parse(noString[0].function.arguments).command).toBe(1);
      expect(applyShellEncoding(null)).toBeNull();
    });

    it("keeps the raw command text out of the parser so its own output is unchanged", () => {
      // The parser stays pure: encoding is applied by the executor, not by parsing.
      const command = "Set-Content -Path 'C:\\a.txt' -Value 'chào'";
      const { toolCalls } = parseShellToolCalls("```powershell\n" + command + "\n```", tools, "muw");
      expect(JSON.parse(toolCalls[0].function.arguments).command).toBe(command);
    });
  });
});
