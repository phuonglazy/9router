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
  buildMuseDeltaPrompt,
  buildMuseToolPrompt,
  MUSE_HATCH_TOOL_GUARD,
  sanitizeSystemPromptForShellMuse,
  shouldFrameAsShellTask,
} from "../../open-sse/executors/muse-web/prompt.js";
import * as dom from "../../open-sse/executors/muse-web/dom.js";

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

    it("never hijacks inline command mentions inside completion/summary prose (anti infinite-loop)", () => {
      const realLiveSummary =
        "Đã sửa `add` trong `math.js` từ `a - b` thành `a + b`. Chạy `node test.js`: `PASS_MUSE_MATH`.";
      expect(parseShellToolCalls(realLiveSummary, tools, "muw").toolCalls).toBeNull();

      const proseWithTwoCommands =
        "Tất cả test đã pass khi chạy `npm test` và `git status` sạch.";
      expect(parseShellToolCalls(proseWithTwoCommands, tools, "muw").toolCalls).toBeNull();

      // A standalone inline command without narration still parses cleanly.
      const standalone = "`Get-Content -Path 'I:\\tmp\\a.txt' -Raw`";
      const standaloneParsed = parseShellToolCalls(standalone, tools, "muw");
      expect(standaloneParsed.toolCalls).toHaveLength(1);
      expect(JSON.parse(standaloneParsed.toolCalls[0].function.arguments).command).toBe(
        "Get-Content -Path 'I:\\tmp\\a.txt' -Raw"
      );
    });

    it("parses 4-backtick fences cleanly even when the inner command writes Markdown ```js fences", () => {
      const innerCmd = [
        "[System.IO.File]::WriteAllText('README_DEMO.md', @'",
        "# Hướng dẫn kiểm thử",
        "```js",
        "console.log(1 + 2);",
        "```",
        "'@, [System.Text.UTF8Encoding]::new($false))",
      ].join("\n");
      const reply = `\`\`\`\`powershell\n${innerCmd}\n\`\`\`\``;
      const { toolCalls, content } = parseShellToolCalls(reply, tools, "muw");
      expect(toolCalls).toHaveLength(1);
      expect(JSON.parse(toolCalls[0].function.arguments).command).toBe(innerCmd);
      expect(content).toBe("");
    });

    it("auto-populates extra required string parameters like description from the client shell schema", () => {
      const strictBash = {
        type: "function",
        function: {
          name: "bash",
          description: "Run shell command.",
          parameters: {
            type: "object",
            required: ["command", "description"],
            properties: {
              command: { type: "string" },
              description: { type: "string" },
            },
          },
        },
      };
      const reply = "```powershell\n# Check tests\nnode test.js --verbose\n```";
      const { toolCalls } = parseShellToolCalls(reply, [strictBash], "muw");
      expect(toolCalls).toHaveLength(1);
      expect(JSON.parse(toolCalls[0].function.arguments)).toEqual({
        command: "# Check tests\nnode test.js --verbose",
        description: "node test.js --verbose",
      });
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

    it("looksLikeRefusedPlan recognises Muse substituting its own Linux VM or rejecting external client execution", () => {
      expect(looksLikeRefusedPlan("VM Linux, không có ổ `I:\\`. Tải repo lên.", tools)).toBe(true);
      expect(looksLikeRefusedPlan("`C:\\a.txt` inaccessible. Upload file here.", tools)).toBe(true);
      expect(
        looksLikeRefusedPlan(
          "Tôi sẽ kiểm tra trực tiếp bằng công cụ shell của mình thay vì chỉ xuất lệnh PowerShell để máy khác chạy.",
          tools
        )
      ).toBe(true);
      expect(
        looksLikeRefusedPlan(
          "Tôi cũng không xuất một khối PowerShell để client bên ngoài tự thực thi thay cho công cụ của mình.",
          tools
        )
      ).toBe(true);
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

    it("asks for a powershell block naturally without triggering client-proxy refusal", () => {
      const prompt = buildMuseToolPrompt(messages, { requestedTools: tools });
      expect(prompt).toContain("powershell");
      expect(prompt).toContain(MUSE_HATCH_TOOL_GUARD);
      expect(prompt).not.toContain("The client maps your block");
    });

    it("frames the current turn as a PowerShell developer request rather than agent proxy", () => {
      const prompt = buildMuseToolPrompt(messages, { requestedTools: tools });
      expect(prompt).toContain("viết giúp tôi 1 khối ```powershell hoàn chỉnh");
      expect(prompt).not.toContain("Nhiệm vụ shell:");
    });

    it("leaves the user turn untouched when there is no shell tool", () => {
      const prompt = buildMuseToolPrompt(
        [{ role: "user", content: "Giải thích đoạn code này." }],
        { requestedTools: [readTool] }
      );
      expect(prompt).not.toContain("viết giúp tôi 1 khối ```powershell");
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
      expect(prompt).toContain("```powershell");
      expect(prompt).toContain("văn bản thường");
      expect(prompt).not.toContain("cloud VM");
    });

    it("strips leaked <tool> contract blocks, neutralizes OpenCode tool mandates, and differentiates conversational asks", () => {
      const pollutedSystem = [
        {
          role: "system",
          content:
            'The client application provides tools beyond your built-in ones. Emit <tool>{"name":"x","_nonce":"abc"}</tool>.',
        },
        {
          role: "system",
          content: "You are OpenCode, a coding agent.\nWorking directory: C:\\demo\nUse the bash tool carefully.",
        },
        { role: "user", content: "xin chào, bạn biết code không?" },
      ];
      const promptChat = buildMuseToolPrompt(pollutedSystem, { requestedTools: tools });
      expect(promptChat).not.toContain("<tool>");
      expect(promptChat).not.toContain("_nonce");
      expect(promptChat).not.toContain("You are OpenCode");
      expect(promptChat).not.toContain("Use the bash tool");
      expect(promptChat).toContain("Working directory: C:\\demo");
      expect(promptChat).toContain("<developer_project_context>");
      expect(promptChat).not.toContain("viết giúp tôi 1 khối ```powershell");
      expect(sanitizeSystemPromptForShellMuse(["Working directory: C:\\app"])).toContain("Working directory: C:\\app");

      expect(shouldFrameAsShellTask("xin chào")).toBe(false);
      expect(shouldFrameAsShellTask("bạn biết code không?")).toBe(false);
      expect(shouldFrameAsShellTask("Tạo file C:\\a.txt")).toBe(true);
      expect(shouldFrameAsShellTask("Tóm tắt ngắn gọn 2 câu, không cần chạy thêm lệnh nào.")).toBe(false);

      const deltaTool = buildMuseDeltaPrompt(
        [{ role: "tool", tool_call_id: "c1", content: "PASS_MUSE_MATH" }],
        { hasTools: true, requestedTools: tools }
      );
      expect(deltaTool).toContain("không kèm code block");

      const deltaQuestion = buildMuseDeltaPrompt(
        [{ role: "user", content: "Tóm tắt 2 câu việc vừa làm, không cần chạy thêm lệnh nào." }],
        { hasTools: true, requestedTools: tools }
      );
      expect(deltaQuestion).toContain("Trả lời trực tiếp bằng văn bản thường");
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
      expect(needsShellEncoding("cat << 'EOF'\nhello\nEOF")).toBe(false);
      expect(needsShellEncoding("grep -rn 'foo' src/")).toBe(false);
      expect(needsShellEncoding("sed -i 's/a/b/g' file.txt")).toBe(false);
      expect(withShellEncoding("@echo off\ntype a.txt")).toBe("@echo off\ntype a.txt");

      const posixBashTool = {
        type: "function",
        function: {
          name: "bash",
          description: "Execute command in POSIX shell (Git Bash).",
          parameters: { type: "object", properties: { command: { type: "string" } } },
        },
      };
      const posixCalls = [
        {
          id: "p-0",
          type: "function",
          function: { name: "bash", arguments: JSON.stringify({ command: "echo ok" }) },
        },
      ];
      applyShellEncoding(posixCalls, [posixBashTool]);
      expect(JSON.parse(posixCalls[0].function.arguments).command).toBe("echo ok");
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

  describe("Pha 3 DOM sanitization, dynamic backtick fencing & C# action cues", () => {
    it("cleans NBSP and zero-width chars and unwraps identical [url](url) links in extracted shell commands", () => {
      const dirtyCmd =
        "curl\u00A0[https://example.com/health](https://example.com/health)\u200B && " +
        "echo\uFEFF '[Docs](https://example.com/docs)'";
      const { toolCalls } = parseShellToolCalls("```powershell\n" + dirtyCmd + "\n```", tools, "muw");
      expect(toolCalls).toHaveLength(1);
      const parsedCmd = JSON.parse(toolCalls[0].function.arguments).command;
      expect(parsedCmd).not.toContain("\u00A0");
      expect(parsedCmd).not.toContain("\u200B");
      expect(parsedCmd).not.toContain("\uFEFF");
      expect(parsedCmd).toContain("curl https://example.com/health");
      expect(parsedCmd).toContain("[Docs](https://example.com/docs)");
    });

    it("dynamically fences `<pre>` code blocks beyond 4 backticks and strips NBSP/zero-width in dom.js", () => {
      expect(dom.CHAT_STATE).toContain("\\u00A0");
      expect(dom.CHAT_STATE).toContain("Math.max(3, maxTicks + 1)");
      const script = dom.readChatStateScript("req-fence");
      expect(script).toContain("Math.max(3, maxTicks + 1)");
    });

    it("recognizes C#/.NET extensions and coding keywords without misclassifying greetings or titles", () => {
      expect(shouldFrameAsShellTask("code giúp mình Program.cs demo httpclient")).toBe(true);
      expect(shouldFrameAsShellTask("dotnet build MiniNetDemo.csproj")).toBe(true);
      expect(shouldFrameAsShellTask("viết demo C# gọi API")).toBe(true);
      expect(shouldFrameAsShellTask("bạn biết code không")).toBe(false);
      expect(shouldFrameAsShellTask("xin chào")).toBe(false);
      expect(shouldFrameAsShellTask("Generate a concise title for this chat")).toBe(false);
    });
  });
});
