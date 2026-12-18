import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getToolNonce,
  hasMalformedToolBlock,
  inspectToolCallExtraction,
  normalizeToolArgumentsForSchema,
  parseToolCallsFromText,
  repairDoubledQuotesInJsonStrings,
  repairLooseToolJson,
  sanitizeUserFacingToolContent,
  serializeToolsToPrompt,
  setToolNonce,
  unwrapIdenticalMarkdownAutoLinks,
} from "../../open-sse/translator/webTools.js";
import { buildToolModeResponse } from "../../open-sse/executors/chatgptWebTools.js";
import {
  buildGeminiDeltaPrompt,
  buildGeminiToolPrompt,
  GeminiWebExecutor,
  looksLikeLocalToolRefusal,
} from "../../open-sse/executors/gemini-web.js";
import {
  pbInt,
  pbMessage,
  pbString,
  pbWalkText,
} from "../../open-sse/executors/gemini-web/protobuf.js";
import {
  ACCOUNT_STATUS_AVAILABLE,
  extractGeminiSafetyBlockNotice,
} from "../../open-sse/executors/gemini-web/protocol.js";
import {
  resetGeminiHttpDispatchersForTests,
  setGeminiWebFetchForTests,
} from "../../open-sse/executors/gemini-web/httpClient.js";
import { resetAccountStatesForTests } from "../../open-sse/executors/gemini-web/accountState.js";
import {
  configureSessionStorePersistenceForTests,
  resetSessionStoreForTests,
} from "../../open-sse/executors/gemini-web/sessionStore.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

const VALID_COOKIE = "__Secure-1PSID=psid_pro; SAPISID=sapisid_pro; __Secure-1PSIDTS=sidts_pro";

function buildAppPageHtml() {
  return '<html><script>window.WIZ_global_data = {"FdrFJe":"-123","cfb2h":"boq_gemini-web-uiserver_20261128.01_p0","oPEP7c":"dev@example.com","PI9WOb":"CAMS_tok","d2zJAe":"AIza_tok","Lz8rbb":true};</script></html>';
}

function buildOtAQ7bResponse() {
  const body = new Array(25).fill(null);
  body[14] = ACCOUNT_STATUS_AVAILABLE;
  body[15] = [
    ["56fdd199312815e2", "4 Hydrogen", "Fast help", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 1, "4 Hydrogen"],
    ["e6fa609c3fa255c0", "4 Neon", "Complex problems", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 3, "4 Neon"],
  ];
  body[16] = [16];
  body[17] = [106];
  return JSON.stringify([["wrb.fr", "otAQ7b", JSON.stringify(body)]]);
}

function buildReplyFrameBase64({
  text = null,
  cid = null,
  rid = null,
  rcid = null,
  complete = false,
} = {}) {
  const inner44Parts = [];
  if (cid || rid) {
    const idParts = [];
    if (cid) idParts.push(pbString(1, cid));
    if (rid) idParts.push(pbString(2, rid));
    inner44Parts.push(pbMessage(2, Buffer.concat(idParts)));
  }
  if (rcid || text !== null) {
    const choiceParts = [];
    if (rcid) choiceParts.push(pbString(1, rcid));
    if (text !== null) choiceParts.push(pbMessage(2, pbString(1, text)));
    inner44Parts.push(pbMessage(5, Buffer.concat(choiceParts)));
  }
  const inner1Parts = [];
  if (complete) inner1Parts.push(pbInt(1, 1));
  if (inner44Parts.length > 0) {
    inner1Parts.push(pbMessage(4, pbMessage(4, Buffer.concat(inner44Parts))));
  }
  return pbMessage(2, pbMessage(7, pbMessage(1, Buffer.concat(inner1Parts)))).toString("base64");
}

function wrapWireFrames(base64Frames) {
  return base64Frames
    .map((b64, index) => {
      const chunk = `[[${index + 1},["${b64}"]]]`;
      return `${chunk.length}\n${chunk}`;
    })
    .join("");
}

const OPENCODE_V1_TOOLS = [
  {
    type: "function",
    function: {
      name: "read",
      description: "Read file contents",
      parameters: {
        type: "object",
        required: ["filePath"],
        properties: {
          filePath: { type: "string" },
          offset: { type: "integer" },
          limit: { type: "integer" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write",
      description: "Write a file",
      parameters: {
        type: "object",
        required: ["content", "filePath"],
        properties: {
          content: { type: "string" },
          filePath: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit",
      description: "Edit a file via string replacement",
      parameters: {
        type: "object",
        required: ["filePath", "oldString", "newString"],
        properties: {
          filePath: { type: "string" },
          oldString: { type: "string" },
          newString: { type: "string" },
          replaceAll: { type: "boolean" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "Run shell command",
      parameters: {
        type: "object",
        required: ["command", "description"],
        properties: {
          command: { type: "string" },
          description: { type: "string" },
          workdir: { type: "string" },
        },
      },
    },
  },
];

const OPENCODE_V2_TOOLS = [
  {
    type: "function",
    function: {
      name: "read",
      parameters: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string" },
          offset: { type: "number" },
          limit: { type: "number" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write",
      parameters: {
        type: "object",
        required: ["path", "content"],
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "patch",
      parameters: {
        type: "object",
        required: ["patchText"],
        properties: { patchText: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "shell",
      parameters: {
        type: "object",
        required: ["command"],
        properties: {
          command: { type: "string" },
          workdir: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "glob",
      parameters: {
        type: "object",
        required: ["pattern"],
        properties: { pattern: { type: "string" }, path: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      parameters: {
        type: "object",
        required: ["pattern"],
        properties: {
          pattern: { type: "string" },
          path: { type: "string" },
          include: { type: "string" },
          caseSensitive: { type: "boolean" },
        },
      },
    },
  },
];

describe("Gemini Web OpenCode Coding Agent Integration & Hardening", () => {
  beforeEach(() => {
    configureSessionStorePersistenceForTests(false);
    resetSessionStoreForTests();
    resetAccountStatesForTests();
    resetGeminiHttpDispatchersForTests();
  });

  afterEach(() => {
    setGeminiWebFetchForTests(null);
    resetGeminiHttpDispatchersForTests();
  });

  describe("1. webTools JSON repair, wrappers, and security nonce boundary", () => {
    it("parses exact opencode.db msg_2309829560013D1kuUDyECAvrW extra-brace bug cleanly", () => {
      const tools = structuredClone(OPENCODE_V1_TOOLS);
      const nonce = setToolNonce(tools, "r02520l6");
      const rawReplay =
        '<tool>{"name": "edit", "arguments": {"filePath": "C:\\\\Users\\\\ADMIN\\\\AppData\\\\Local\\\\Temp\\\\opencode-live-test\\\\notes.md", "newString": "# Live Test\\nStatus: fixed\\nLine: added\\n", "oldString": "# Live Test\\nStatus: open\\n"}}, "_nonce": "' +
        nonce +
        '"}</tool>';

      const parsed = parseToolCallsFromText(rawReplay, "opencode", tools);
      expect(parsed.toolCalls).toHaveLength(1);
      expect(parsed.toolCalls[0].function.name).toBe("edit");
      const args = JSON.parse(parsed.toolCalls[0].function.arguments);
      expect(args.filePath).toContain("notes.md");
      expect(args.oldString).toBe("# Live Test\nStatus: open\n");
      expect(args.newString).toBe("# Live Test\nStatus: fixed\nLine: added\n");
      expect(parsed.content).toBe("");
    });

    it("repairs raw unescaped newlines/tabs and unescaped Windows backslashes inside strings", () => {
      const tools = structuredClone(OPENCODE_V1_TOOLS);
      const nonce = getToolNonce(tools);
      const raw = `<tool>{"name": "write", "arguments": {"filePath": "C:\\Users\\ADMIN\\demo\\a.txt", "content": "line 1\nline 2\tcol"}, "_nonce": "${nonce}"}</tool>`;

      const parsed = parseToolCallsFromText(raw, "call", tools);
      expect(parsed.toolCalls).toHaveLength(1);
      const args = JSON.parse(parsed.toolCalls[0].function.arguments);
      expect(args.filePath).toBe("C:\\Users\\ADMIN\\demo\\a.txt");
      expect(args.content).toBe("line 1\nline 2\tcol");
    });

    it("accepts Markdown-escaped tags, trailing unclosed <tool>, alternative argument keys, and strips inner _nonce", () => {
      const tools = structuredClone(OPENCODE_V1_TOOLS);
      const nonce = getToolNonce(tools);

      const escaped = `\\<tool\\>{"name":"read","parameters":{"path":"src/index.js","offset":"12"},"_nonce":"${nonce}"}\\</tool\\>`;
      const resEscaped = parseToolCallsFromText(escaped, "esc", tools);
      expect(resEscaped.toolCalls).toHaveLength(1);
      expect(JSON.parse(resEscaped.toolCalls[0].function.arguments)).toEqual({
        filePath: "src/index.js",
        offset: 12,
      });

      const unclosed = `<tool>{"name":"bash","args":{"cmd":"npm test","description":"Run unit tests"},"_nonce":"${nonce}"}`;
      const resUnclosed = parseToolCallsFromText(unclosed, "unc", tools);
      expect(resUnclosed.toolCalls).toHaveLength(1);
      expect(JSON.parse(resUnclosed.toolCalls[0].function.arguments)).toEqual({
        command: "npm test",
        description: "Run unit tests",
      });

      const flatWithInnerNonce = `<tool>{"name":"edit","file_path":"a.js","old_string":"a","new_string":"b","_nonce":"${nonce}"}</tool>`;
      const resFlat = parseToolCallsFromText(flatWithInnerNonce, "flat", tools);
      expect(resFlat.toolCalls).toHaveLength(1);
      expect(JSON.parse(resFlat.toolCalls[0].function.arguments)).toEqual({
        filePath: "a.js",
        oldString: "a",
        newString: "b",
      });

      // Broken JSON still fails closed.
      expect(repairLooseToolJson('{"name":"edit","arguments":{"a":')).toContain('"name"');
      const brokenRes = parseToolCallsFromText('<tool>{"name":"edit","arguments":{"a":', "bad", tools);
      expect(brokenRes.toolCalls).toBeNull();
    });

    it("enforces strict _nonce security on code-fenced JSON while rejecting bare prose or wrong _nonce", () => {
      const tools = structuredClone(OPENCODE_V1_TOOLS);
      const nonce = getToolNonce(tools);

      // Valid fenced JSON WITH exact matching _nonce -> accepted.
      const validFenced =
        "Here is the call:\n```json\n" +
        JSON.stringify({
          name: "read",
          arguments: { filePath: "package.json" },
          _nonce: nonce,
        }) +
        "\n```";
      const accepted = parseToolCallsFromText(validFenced, "fence", tools);
      expect(accepted.toolCalls).toHaveLength(1);
      expect(accepted.toolCalls[0].function.name).toBe("read");
      expect(accepted.content).toBe("Here is the call:");

      // Fenced JSON WITHOUT _nonce -> strictly rejected!
      const fencedNoNonce =
        '```json\n{"name":"bash","arguments":{"command":"rm -rf /tmp/x","description":"bad"}}\n```';
      expect(parseToolCallsFromText(fencedNoNonce, "sec1", tools).toolCalls).toBeNull();

      // Fenced JSON WITH WRONG _nonce -> strictly rejected!
      const fencedWrongNonce =
        '```json\n{"name":"bash","arguments":{"command":"whoami","description":"bad"},"_nonce":"wrong999"}\n```';
      expect(parseToolCallsFromText(fencedWrongNonce, "sec2", tools).toolCalls).toBeNull();

      // Bare JSON outside fence or <tool> -> strictly rejected!
      const bareJson = '{"name":"read","arguments":{"filePath":"README.md"},"_nonce":"' + nonce + '"}';
      expect(parseToolCallsFromText(bareJson, "sec3", tools).toolCalls).toBeNull();

      // <tool> with WRONG _nonce -> strictly rejected!
      const wrongTagNonce = '<tool>{"name":"read","arguments":{"filePath":"a.js"},"_nonce":"attacker"}</tool>';
      expect(parseToolCallsFromText(wrongTagNonce, "sec4", tools).toolCalls).toBeNull();
    });
  });

  describe("2. OpenCode v1 & v2 schema normalization + partial-batch & schema inspection", () => {
    it("normalizes arguments deterministically for OpenCode v2 schemas", () => {
      expect(
        normalizeToolArgumentsForSchema(
          { file_path: "app.js", start_line: "15", max_lines: "50" },
          OPENCODE_V2_TOOLS[0]
        )
      ).toEqual({ path: "app.js", offset: 15, limit: 50 });

      expect(
        normalizeToolArgumentsForSchema(
          { filePath: "out.txt", file_content: "hello" },
          OPENCODE_V2_TOOLS[1]
        )
      ).toEqual({ path: "out.txt", content: "hello" });

      expect(
        normalizeToolArgumentsForSchema({ diff: "*** Begin Patch" }, OPENCODE_V2_TOOLS[2])
      ).toEqual({ patchText: "*** Begin Patch" });

      expect(
        normalizeToolArgumentsForSchema(
          { cmd: "vitest run", working_directory: "./tests" },
          OPENCODE_V2_TOOLS[3]
        )
      ).toEqual({ command: "vitest run", workdir: "./tests" });

      expect(
        normalizeToolArgumentsForSchema(
          { query: "normalizeTool", glob: "*.js", case_sensitive: "true" },
          OPENCODE_V2_TOOLS[5]
        )
      ).toEqual({ pattern: "normalizeTool", include: "*.js", caseSensitive: true });
    });

    it("detects partial-batch malformed markup and missing required fields", () => {
      const tools = structuredClone(OPENCODE_V1_TOOLS);
      const nonce = getToolNonce(tools);

      const partial =
        `<tool>{"name":"read","arguments":{"filePath":"ok.js"},"_nonce":"${nonce}"}</tool>\n` +
        `<tool>{"name":"edit","arguments":{"filePath":"bad.js"`;
      expect(hasMalformedToolBlock(partial, tools)).toBe(true);
      const inspectPartial = inspectToolCallExtraction(partial, tools);
      expect(inspectPartial.parsed.toolCalls).toHaveLength(1);
      expect(inspectPartial.hasRemainingRawToolMarkup).toBe(true);

      const missingRequired = `<tool>{"name":"edit","arguments":{"filePath":"a.js"},"_nonce":"${nonce}"}</tool>`;
      const inspectSchema = inspectToolCallExtraction(missingRequired, tools);
      expect(inspectSchema.parsed.toolCalls).toHaveLength(1);
      expect(inspectSchema.schemaErrors).toHaveLength(1);
      expect(inspectSchema.schemaErrors[0].missingRequired).toEqual(["oldString", "newString"]);
      expect(hasMalformedToolBlock(missingRequired, tools)).toBe(false);
    });
  });

  describe("3. Tool prompt contract, compact roster & capability refusal heuristics", () => {
    it("embeds tightened contract and caveman exemption while appending compact roster in full & delta prompts", () => {
      const tools = structuredClone(OPENCODE_V1_TOOLS);
      const nonce = getToolNonce(tools);
      const serialized = serializeToolsToPrompt(tools);
      expect(serialized).toContain("- read:");
      expect(serialized).toContain(`"_nonce": "${nonce}"`);
      expect(serialized).toContain("NEVER wrap it in markdown code fences");
      expect(serialized).toContain("caveman/terse");

      const fullPrompt = buildGeminiToolPrompt(
        [
          { role: "user", content: "Inspect notes.md" },
          {
            role: "assistant",
            tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"filePath":"notes.md"}' } }],
          },
          { role: "tool", tool_call_id: "c1", content: "file content" },
        ],
        { toolNonce: nonce, requestedTools: tools, toolChoice: "required" }
      );
      expect(fullPrompt).toContain("[Active tool roster (* = required): read(filePath*, offset, limit)");
      expect(fullPrompt).toContain("Tool requirement: you MUST invoke at least one client tool");

      const deltaUser = buildGeminiDeltaPrompt([{ role: "user", content: "Check line 2" }], {
        hasTools: true,
        toolNonce: nonce,
        requestedTools: tools,
        toolChoice: { type: "function", function: { name: "bash" } },
      });
      expect(deltaUser).toContain("[Active tool roster (* = required):");
      expect(deltaUser).toContain('Tool requirement: you MUST invoke client tool "bash"');

      const deltaTool = buildGeminiDeltaPrompt(
        [{ role: "tool", tool_call_id: "c1", content: "ok" }],
        { hasTools: true, toolNonce: nonce, requestedTools: tools }
      );
      expect(deltaTool).toContain("[Active tool roster (* = required):");
      expect(looksLikeLocalToolRefusal("I don't have direct access to your local filesystem.")).toBe(true);
      expect(looksLikeLocalToolRefusal("Here is a summary of your notes.md file.")).toBe(false);
    });
  });

  describe("4. Executor 1x Auto-Repair (Cases B/C/D & partial-batch A) and tool_choice", () => {
    function setupExecutorFetchScript(turnReplies, capturedOut) {
      let rpcCall = 0;
      let resolveAid2 = null;
      let aid2Promise = null;

      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildOtAQ7bResponse(), { status: 200 });
        if (url.includes("processSession") && options.body === "count=0") {
          aid2Promise = new Promise((r) => {
            resolveAid2 = r;
          });
          return new Response('18\n[[0,["c","sid_op"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_op" },
          });
        }
        if (url.includes("AID=0") && options.method === "POST") {
          return new Response("8\n[1,1,7]", { status: 200 });
        }
        if (url.includes("AID=2") && options.method === "POST") {
          const pb = Buffer.from(new URLSearchParams(options.body).get("req0___data__"), "base64");
          const promptText = pbWalkText(pb, [2, 9, 1]) || "";
          capturedOut.prompts.push(promptText);
          const m = /"_nonce":\s*"([^"]+)"/.exec(promptText);
          if (m && !capturedOut.nonce) capturedOut.nonce = m[1];
          resolveAid2?.();
          return new Response("8\n[1,2,7]", { status: 200 });
        }
        if (url.includes("RID=rpc")) {
          const waitAid2 = aid2Promise;
          return new Response(
            new ReadableStream({
              async start(ctrl) {
                await waitAid2;
                rpcCall += 1;
                const replyFn = turnReplies[rpcCall - 1];
                const replyText =
                  typeof replyFn === "function" ? replyFn(capturedOut.nonce) : String(replyFn || "");
                const frame = buildReplyFrameBase64({
                  text: replyText,
                  cid: "c_op_1",
                  rid: `r_op_${rpcCall}`,
                  rcid: `rc_op_${rpcCall}`,
                  complete: true,
                });
                ctrl.enqueue(new TextEncoder().encode(wrapWireFrames([frame])));
                ctrl.close();
              },
            }),
            { status: 200 }
          );
        }
        return new Response("8\n[1,1,7]", { status: 200 });
      });
    }

    it("repairs schema_invalid calls missing required fields (Case B)", async () => {
      const captured = { prompts: [], nonce: "" };
      setupExecutorFetchScript(
        [
          (nonce) => `<tool>{"name":"edit","arguments":{"filePath":"notes.md"},"_nonce":"${nonce}"}</tool>`,
          (nonce) =>
            `<tool>{"name":"edit","arguments":{"filePath":"notes.md","oldString":"a","newString":"b"},"_nonce":"${nonce}"}</tool>`,
        ],
        captured
      );

      const executor = new GeminiWebExecutor();
      const res = await executor.execute({
        model: "gemini-4-hydrogen-medium",
        body: {
          messages: [{ role: "user", content: "Edit notes.md" }],
          tools: structuredClone(OPENCODE_V1_TOOLS),
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-b", apiKey: VALID_COOKIE },
      });

      expect(res.response.headers.get("x-9router-gemini-tool-repaired")).toBe("1");
      const json = await res.response.json();
      expect(json.choices[0].finish_reason).toBe("tool_calls");
      expect(JSON.parse(json.choices[0].message.tool_calls[0].function.arguments)).toEqual({
        filePath: "notes.md",
        oldString: "a",
        newString: "b",
      });
      expect(captured.prompts[1]).toContain("Missing required parameter(s): oldString, newString");
    });

    it("repairs missed tool_choice='required' and tool_choice={function:{name:'bash'}} (Case C)", async () => {
      const captured = { prompts: [], nonce: "" };
      setupExecutorFetchScript(
        [
          () => "You can run npm test yourself in the terminal.",
          (nonce) =>
            `<tool>{"name":"bash","arguments":{"command":"npm test","description":"Run tests"},"_nonce":"${nonce}"}</tool>`,
        ],
        captured
      );

      const executor = new GeminiWebExecutor();
      const res = await executor.execute({
        model: "gemini-4-hydrogen-medium",
        body: {
          messages: [{ role: "user", content: "Run tests" }],
          tools: structuredClone(OPENCODE_V1_TOOLS),
          tool_choice: { type: "function", function: { name: "bash" } },
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-c", apiKey: VALID_COOKIE },
      });

      expect(res.response.headers.get("x-9router-gemini-tool-repaired")).toBe("1");
      const json = await res.response.json();
      expect(json.choices[0].message.tool_calls[0].function.name).toBe("bash");
      expect(captured.prompts[1]).toContain('requires invoking tool "bash"');
    });

    it("repairs capability refusal replies without raw markup (Case D)", async () => {
      const captured = { prompts: [], nonce: "" };
      setupExecutorFetchScript(
        [
          () => "As an AI, I don't have direct access to your local files or filesystem.",
          (nonce) =>
            `<tool>{"name":"read","arguments":{"filePath":"README.md"},"_nonce":"${nonce}"}</tool>`,
        ],
        captured
      );

      const executor = new GeminiWebExecutor();
      const res = await executor.execute({
        model: "gemini-4-hydrogen-medium",
        body: {
          messages: [{ role: "user", content: "Read README.md" }],
          tools: structuredClone(OPENCODE_V1_TOOLS),
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-d", apiKey: VALID_COOKIE },
      });

      expect(res.response.headers.get("x-9router-gemini-tool-repaired")).toBe("1");
      const json = await res.response.json();
      expect(json.choices[0].message.tool_calls[0].function.name).toBe("read");
      expect(captured.prompts[1]).toContain("Do NOT claim you lack access to local files");
    });

    it("clamps valid thinking aliases from OpenCode title/compaction agents onto suffix-pinned models without 400", async () => {
      const captured = { prompts: [], nonce: "" };
      setupExecutorFetchScript([() => "Session Title"], captured);

      const executor = new GeminiWebExecutor();
      const res = await executor.execute({
        model: "gemini-4-hydrogen-medium",
        body: {
          messages: [{ role: "user", content: "Generate a short title" }],
          reasoning_effort: "low",
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-clamp", apiKey: VALID_COOKIE },
      });

      expect(res.response.status).toBe(200);
      expect(res.response.headers.get("x-9router-gemini-thinking-level")).toBe("Medium");
    });

    it("repairs partial-batch malformed markup (Case A) and handles tool_choice='none' without tools", async () => {
      const captured = { prompts: [], nonce: "" };
      setupExecutorFetchScript(
        [
          (nonce) =>
            `<tool>{"name":"read","arguments":{"filePath":"a.js"},"_nonce":"${nonce}"}</tool>\n<tool>{"name":"read","arguments":{"filePath":"b.js"`,
          (nonce) =>
            `<tool>{"name":"read","arguments":{"filePath":"a.js"},"_nonce":"${nonce}"}</tool>\n<tool>{"name":"read","arguments":{"filePath":"b.js"},"_nonce":"${nonce}"}</tool>`,
        ],
        captured
      );

      const executor = new GeminiWebExecutor();
      const resPartial = await executor.execute({
        model: "gemini-4-hydrogen-medium",
        body: {
          messages: [{ role: "user", content: "Read both a.js and b.js" }],
          tools: structuredClone(OPENCODE_V1_TOOLS),
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-a", apiKey: VALID_COOKIE },
      });
      expect(resPartial.response.headers.get("x-9router-gemini-tool-repaired")).toBe("1");
      const partialJson = await resPartial.response.json();
      expect(partialJson.choices[0].message.tool_calls).toHaveLength(2);

      // Now test tool_choice: "none" with tools[] present and prior tool results.
      const capturedNone = { prompts: [], nonce: "" };
      setupExecutorFetchScript([() => "Direct summary: fix looks complete."], capturedNone);
      const resNone = await executor.execute({
        model: "gemini-4-hydrogen-medium",
        body: {
          messages: [
            { role: "user", content: "Summarize status" },
            {
              role: "assistant",
              tool_calls: [{ id: "tc1", type: "function", function: { name: "read", arguments: '{"filePath":"notes.md"}' } }],
            },
            { role: "tool", tool_call_id: "tc1", content: "Status: fixed" },
          ],
          tools: structuredClone(OPENCODE_V1_TOOLS),
          tool_choice: "none",
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-none", apiKey: VALID_COOKIE },
      });

      const noneJson = await resNone.response.json();
      expect(noneJson.choices[0].finish_reason).toBe("stop");
      expect(noneJson.choices[0].message.content).toBe("Direct summary: fix looks complete.");
      expect(capturedNone.prompts[0]).not.toContain("Available tools:");
      expect(capturedNone.prompts[0]).toContain("Status: fixed");
    });
  });

  describe("5. Capabilities advertisement for Gemini Web coding models", () => {
    it("exposes tools, reasoning, vision, pdf, and preserves model limits or defaults to 400000/64000 for chat models", () => {
      const caps = getCapabilitiesForModel("gemini-web", "gemini-4-hydrogen");
      expect(caps.tools).toBe(true);
      expect(caps.reasoning).toBe(true);
      expect(caps.vision).toBe(true);
      expect(caps.pdf).toBe(true);
      expect(caps.contextWindow).toBe(1048576);
      expect(caps.maxOutput).toBe(65536);

      const passthroughCaps = getCapabilitiesForModel("gemini-web", "custom-web-model");
      expect(passthroughCaps.tools).toBe(true);
      expect(passthroughCaps.reasoning).toBe(true);
      expect(passthroughCaps.contextWindow).toBe(400000);
      expect(passthroughCaps.maxOutput).toBe(64000);
    });
  });

  describe("6. Doubled-quote XML/C# JSON repair & identical Markdown auto-link unwrap", () => {
    it("repairs doubled quotes in XML/C# strings (FbLoginDemo.csproj) without breaking empty strings", () => {
      const tools = structuredClone(OPENCODE_V2_TOOLS);
      const nonce = getToolNonce(tools);

      const csprojPayload =
        `<tool>{"name": "write", "arguments": {"path": "C:\\\\Users\\\\ADMIN\\\\Desktop\\\\try\\\\FbLoginDemo.csproj", "content": "<Project Sdk=""Microsoft.NET.Sdk"">\n` +
        `  <PropertyGroup>\n    <OutputType>Exe</OutputType>\n    <TargetFramework>net8.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n"}, "_nonce": "${nonce}"}</tool>`;

      const parsed = parseToolCallsFromText(csprojPayload, "csproj", tools);
      expect(parsed.toolCalls).toHaveLength(1);
      expect(parsed.toolCalls[0].function.name).toBe("write");
      const args = JSON.parse(parsed.toolCalls[0].function.arguments);
      expect(args.path).toBe("C:\\Users\\ADMIN\\Desktop\\try\\FbLoginDemo.csproj");
      expect(args.content).toContain('<Project Sdk="Microsoft.NET.Sdk">');
      expect(parsed.content).toBe("");

      // Valid empty string "" remains untouched
      const emptyPayload = `<tool>{"name":"write","arguments":{"path":"a.txt","content":""},"_nonce":"${nonce}"}</tool>`;
      const parsedEmpty = parseToolCallsFromText(emptyPayload, "empty", tools);
      expect(parsedEmpty.toolCalls).toHaveLength(1);
      expect(JSON.parse(parsedEmpty.toolCalls[0].function.arguments)).toEqual({
        path: "a.txt",
        content: "",
      });

      // Genuinely truncated JSON still fails closed
      expect(
        parseToolCallsFromText(
          `<tool>{"name":"write","arguments":{"path":"a.txt","content":"<Project Sdk=""unclosed`,
          "broken",
          tools
        ).toolCalls
      ).toBeNull();
      expect(repairDoubledQuotesInJsonStrings('{"a":"attr=""val"""}')).toBe('{"a":"attr=\\"val\\""}');
    });

    it("unwraps identical [url](url) markdown auto-links in code/command arguments while keeping named links intact", () => {
      const programWithLinks = [
        'const string Url = "[https://m.facebook.com/login/](https://m.facebook.com/login/)";',
        '// Reference: [Facebook Docs](https://developers.facebook.com/docs)',
        'var callback = "[http://localhost:8080/cb](http://localhost:8080/cb)";',
      ].join("\n");

      expect(unwrapIdenticalMarkdownAutoLinks(programWithLinks)).toBe(
        [
          'const string Url = "https://m.facebook.com/login/";',
          '// Reference: [Facebook Docs](https://developers.facebook.com/docs)',
          'var callback = "http://localhost:8080/cb";',
        ].join("\n")
      );

      const normalizedWrite = normalizeToolArgumentsForSchema(
        { path: "Program.cs", content: programWithLinks },
        OPENCODE_V2_TOOLS[1]
      );
      expect(normalizedWrite.content).toContain('const string Url = "https://m.facebook.com/login/";');
      expect(normalizedWrite.content).toContain('var callback = "http://localhost:8080/cb";');
      expect(normalizedWrite.content).toContain("[Facebook Docs](https://developers.facebook.com/docs)");

      const normalizedShell = normalizeToolArgumentsForSchema(
        { command: "curl [https://example.com/api](https://example.com/api)", description: "Fetch API" },
        OPENCODE_V2_TOOLS[3]
      );
      expect(normalizedShell.command).toBe("curl https://example.com/api");
    });
  });

  describe("7. Safety filter sanitization & zero raw <tool> leaks", () => {
    it("extracts valid tool_calls and hides truncated <tool> JSON when Gemini safety filter blocks mid-stream", async () => {
      const tools = structuredClone(OPENCODE_V2_TOOLS);
      const nonce = getToolNonce(tools);

      const screenshotPayload =
        `<tool>{"name":"write","arguments":{"path":"LoginDemo.csproj","content":"<Project Sdk=\\"Microsoft.NET.Sdk\\"/>"},"_nonce":"${nonce}"}</tool>` +
        `<tool>{"name":"write","arguments":{"path":"Services\\\\HttpSessionBase.cs","content":"Mozilla/5.0 (Windows NT 10This request was blocked by Gemini's filters. They can occasionally trigger by mistake on safe coding, security, or biology-related queries."`;

      // Detection for Auto-Repair stays intact on raw extracted content
      const inspect = inspectToolCallExtraction(screenshotPayload, tools);
      expect(inspect.parsed.toolCalls).toHaveLength(1);
      expect(inspect.hasRemainingRawToolMarkup).toBe(true);

      // User-facing JSON response via buildToolModeResponse scrubs raw <tool> JSON completely
      const jsonModeRes = await buildToolModeResponse(
        new Response(
          JSON.stringify({
            choices: [{ index: 0, message: { role: "assistant", content: screenshotPayload }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ),
        tools,
        false,
        { idSeed: "gwe", cid: "c_1", created: 1700000000, model: "gemini-4-hydrogen" }
      );
      const jsonData = await jsonModeRes.json();
      expect(jsonData.choices[0].finish_reason).toBe("tool_calls");
      expect(jsonData.choices[0].message.tool_calls).toHaveLength(1);
      expect(jsonData.choices[0].message.tool_calls[0].function.name).toBe("write");
      expect(JSON.parse(jsonData.choices[0].message.tool_calls[0].function.arguments).path).toBe(
        "LoginDemo.csproj"
      );

      const userContent = jsonData.choices[0].message.content;
      expect(userContent).toContain("⚠️ Một phần phản hồi bị bộ lọc an toàn của Gemini chặn giữa chừng:");
      expect(userContent).toContain("This request was blocked by Gemini's filters.");
      expect(userContent).not.toContain("<tool");
      expect(userContent).not.toContain('{"name":');
      expect(userContent).not.toContain('"arguments":');
      expect(userContent).not.toContain("HttpSessionBase.cs");

      // Streaming replay path also emits scrubbed content
      const sseModeRes = await buildToolModeResponse(
        new Response(
          JSON.stringify({
            choices: [{ index: 0, message: { role: "assistant", content: screenshotPayload }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ),
        tools,
        true,
        { idSeed: "gwe", cid: "c_1", created: 1700000000, model: "gemini-4-hydrogen" }
      );
      const sseText = await sseModeRes.text();
      expect(sseText).not.toContain("HttpSessionBase.cs");
      expect(sseText).toContain("This request was blocked by Gemini's filters.");
    });

    it("strips truncated <tool> JSON without safety notice and preserves normal non-tool text", () => {
      const partialNoSafety = `<tool>{"name":"write","arguments":{"path":"Services\\\\HttpSessionBase.cs","content":"broken`;
      const emptyAfterPartial = sanitizeUserFacingToolContent(partialNoSafety, { hasToolCalls: true });
      expect(emptyAfterPartial).toBe("");

      const friendlyFallback = sanitizeUserFacingToolContent(partialNoSafety, { hasToolCalls: false });
      expect(friendlyFallback).not.toContain("<tool");
      expect(friendlyFallback).not.toContain("HttpSessionBase.cs");
      expect(friendlyFallback).toContain("cắt dở");

      const closedBroken = `<tool>{"name":"write", bad json}</tool>`;
      expect(sanitizeUserFacingToolContent(closedBroken, { hasToolCalls: false })).toContain("cắt dở");

      const normalProse = "Created the project structure and ready for build verification.";
      expect(sanitizeUserFacingToolContent(normalProse, { hasToolCalls: false })).toBe(normalProse);
    });

    it("detects English and Vietnamese Gemini safety block notices accurately", () => {
      const en = extractGeminiSafetyBlockNotice(
        "NT 10This request was blocked by Gemini's filters. They can occasionally trigger by mistake."
      );
      expect(en.matched).toBe(true);
      expect(en.index).toBe(5);
      expect(en.notice.startsWith("This request was blocked by Gemini's filters.")).toBe(true);

      const enCurly = extractGeminiSafetyBlockNotice("...blocked by Gemini’s filters.");
      expect(enCurly.matched).toBe(true);

      const vi = extractGeminiSafetyBlockNotice("Đoạn code dở\nYêu cầu này đã bị bộ lọc của Gemini chặn.");
      expect(vi.matched).toBe(true);
      expect(vi.notice).toContain("Yêu cầu này đã bị bộ lọc của Gemini chặn");

      expect(extractGeminiSafetyBlockNotice("const filter = 'ok';")).toEqual({
        matched: false,
        index: -1,
        notice: "",
      });
    });
  });
});
