import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasMalformedToolBlock } from "../../open-sse/translator/webTools.js";
import {
  buildActiveTaskAnchor,
  compactHandoffMessages,
  DEFAULT_HANDOFF_COMPACT_THRESHOLD_CHARS,
  extractSessionGoalSummary,
} from "../../open-sse/executors/gemini-web/contextOptimizer.js";
import {
  computeConversationSkeletonFingerprint,
  computeMessagesFingerprint,
  computeSystemFingerprint,
  configureSessionStorePersistenceForTests,
  flushSessionStoreToDisk,
  getConversationState,
  getPinnedConnectionId,
  resetSessionStoreForTests,
  saveConversationState,
  SESSION_TTL_MS,
} from "../../open-sse/executors/gemini-web/sessionStore.js";
import {
  pbInt,
  pbMessage,
  pbString,
  pbWalk,
  pbWalkText,
} from "../../open-sse/executors/gemini-web/protobuf.js";
import { ACCOUNT_STATUS_AVAILABLE } from "../../open-sse/executors/gemini-web/protocol.js";
import {
  resetGeminiHttpDispatchersForTests,
  setGeminiWebFetchForTests,
} from "../../open-sse/executors/gemini-web/httpClient.js";
import { resetAccountStatesForTests } from "../../open-sse/executors/gemini-web/accountState.js";
import {
  buildGeminiDeltaPrompt,
  GeminiWebExecutor,
  PERIODIC_ANCHOR_INTERVAL,
} from "../../open-sse/executors/gemini-web.js";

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
    ["95a4c0abcba24364", "4 Carbon", "Math & code", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 8, "4 Carbon"],
  ];
  body[16] = [16];
  body[17] = [106];
  return JSON.stringify([["wrb.fr", "otAQ7b", JSON.stringify(body)]]);
}

function buildReplyFrameBase64({
  text = null,
  thought = null,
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
  if (rcid || text !== null || thought !== null) {
    const choiceParts = [];
    if (rcid) choiceParts.push(pbString(1, rcid));
    if (text !== null) choiceParts.push(pbMessage(2, pbString(1, text)));
    if (thought !== null) choiceParts.push(pbMessage(38, pbMessage(1, pbString(1, thought))));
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

describe("Gemini Web Long-Context Pro Upgrades (Resilient Delta-Sync, Compaction, Persistence & Tool Auto-Repair)", () => {
  let tempDirs = [];

  beforeEach(() => {
    configureSessionStorePersistenceForTests(undefined);
    resetSessionStoreForTests();
    resetAccountStatesForTests();
    resetGeminiHttpDispatchersForTests();
  });

  afterEach(() => {
    configureSessionStorePersistenceForTests(undefined);
    resetSessionStoreForTests();
    resetGeminiHttpDispatchersForTests();
    vi.restoreAllMocks();
    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup errors */
      }
    }
    tempDirs = [];
  });

  describe("1. Resilient Delta-Sync (Volatile System Normalization & Tool-Pruning Skeleton Hash)", () => {
    it("ignores volatile timestamps, <system-reminder>, and <git_status> in systemHash while detecting real Plan <-> Build changes", () => {
      const sysTurn1 = [
        {
          role: "system",
          content: [
            "You are OpenCode Build Agent.",
            "Today's date: Sat Nov 28 2026",
            "Current local time: 2026-11-28T23:55:10+07:00",
            "<git_status>\nM src/auth.js\n</git_status>",
            "<system-reminder>Check diagnostics before finishing.</system-reminder>",
          ].join("\n"),
        },
      ];
      const sysTurn2 = [
        {
          role: "system",
          content: [
            "You are OpenCode Build Agent.",
            "Today's date: Sun Nov 29 2026",
            "Current local time: 2026-11-29T00:31:45+07:00",
            "<git_status>\nM src/auth.js\nM src/router.js\n</git_status>",
            "<system-reminder>Updated file diagnostics: 0 errors.</system-reminder>",
          ].join("\n"),
        },
      ];
      const sysPlanMode = [
        {
          role: "system",
          content: "You are OpenCode PLAN Agent. Read-only mode: do NOT modify files.",
        },
      ];

      expect(computeSystemFingerprint(sysTurn1)).toBe(computeSystemFingerprint(sysTurn2));
      expect(computeSystemFingerprint(sysTurn1)).not.toBe(computeSystemFingerprint(sysPlanMode));
    });

    it("keeps Delta-Sync alive across volatile system changes AND OpenCode old tool-output pruning, while resetting on /compact", async () => {
      const aid0Cids = [];
      const aid2Prompts = [];
      let rpcTurn = 0;

      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildOtAQ7bResponse(), { status: 200 });
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_res"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_res" },
          });
        }
        if (url.includes("AID=0") && options.method === "POST") {
          const pb = Buffer.from(new URLSearchParams(options.body).get("req0___data__"), "base64");
          aid0Cids.push(pbWalkText(pb, [1, 8, 5, 1, 72, 1]));
          return new Response("8\n[1,1,7]", { status: 200 });
        }
        if (url.includes("AID=2") && options.method === "POST") {
          const pb = Buffer.from(new URLSearchParams(options.body).get("req0___data__"), "base64");
          aid2Prompts.push(pbWalkText(pb, [2, 9, 1]) || "");
          return new Response("8\n[1,2,7]", { status: 200 });
        }
        if (url.includes("RID=rpc")) {
          rpcTurn += 1;
          const frame = buildReplyFrameBase64({
            text: `Assistant reply ${rpcTurn}`,
            cid: rpcTurn <= 3 ? "c_resilient_1" : "c_compacted_2",
            rid: `r_res_${rpcTurn}`,
            rcid: `rc_res_${rpcTurn}`,
            complete: true,
          });
          return new Response(wrapWireFrames([frame]), { status: 200 });
        }
        return new Response("ok", { status: 200 });
      });

      const executor = new GeminiWebExecutor();
      const tools = [
        {
          type: "function",
          function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } },
        },
      ];

      // Turn 1 (Full): initial user + assistant tool call + huge tool output -> Turn 1 sends all 3 messages
      const hugeDump = "X".repeat(8000);
      const turn1Msgs = [
        {
          role: "system",
          content: "You are OpenCode Build Agent.\nCurrent time: 2026-11-29T00:01:00Z\n<system-reminder>r1</system-reminder>",
        },
        { role: "user", content: "Refactor auth token validator" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_read_1", type: "function", function: { name: "read_file", arguments: '{"path":"src/auth.js"}' } }],
        },
        { role: "tool", tool_call_id: "call_read_1", content: hugeDump },
      ];

      const r1 = await executor.execute({
        model: "gemini-4-neon",
        body: { messages: turn1Msgs, tools: structuredClone(tools), _handshakeDelayMs: 0, _turnSettleMs: 0 },
        stream: false,
        credentials: { connectionId: "conn-res", apiKey: VALID_COOKIE },
        explicitSessionId: null,
      });
      expect(r1.response.headers.get("x-9router-gemini-session-mode")).toBe("full");

      // Turn 2 (Delta):
      // - System prompt has a brand-new timestamp + <git_status> + <system-reminder>!
      // - OpenCode PRUNED the old tool output in turn1Msgs[3] to "[Old tool result content cleared]"!
      const prunedTurn2Msgs = [
        {
          role: "system",
          content:
            "You are OpenCode Build Agent.\nCurrent time: 2026-11-29T00:15:00Z\n<git_status>M src/auth.js</git_status>\n<system-reminder>r2</system-reminder>",
        },
        turn1Msgs[1],
        turn1Msgs[2],
        { role: "tool", tool_call_id: "call_read_1", content: "[Old tool result content cleared]" },
        { role: "assistant", content: "Assistant reply 1" },
        { role: "user", content: "Now add unit tests for expired tokens" },
      ];

      expect(computeMessagesFingerprint(turn1Msgs.slice(1))).not.toBe(
        computeMessagesFingerprint(prunedTurn2Msgs.slice(1, 4))
      );
      expect(computeConversationSkeletonFingerprint(turn1Msgs.slice(1))).toBe(
        computeConversationSkeletonFingerprint(prunedTurn2Msgs.slice(1, 4))
      );

      const r2 = await executor.execute({
        model: "gemini-4-neon",
        body: { messages: prunedTurn2Msgs, tools: structuredClone(tools), _handshakeDelayMs: 0, _turnSettleMs: 0 },
        stream: false,
        credentials: { connectionId: "conn-res", apiKey: VALID_COOKIE },
        explicitSessionId: null,
      });
      expect(r2.response.headers.get("x-9router-gemini-session-mode")).toBe("delta");
      expect(aid0Cids[1]).toBe("c_resilient_1");
      expect(aid2Prompts[1]).toContain("Now add unit tests for expired tokens");
      expect(aid2Prompts[1]).not.toContain("Refactor auth token validator");

      // Turn 3 (/compact rewrites earlier user/assistant history) -> BOTH exact & skeleton hashes differ -> clean "full" reset!
      const compactedTurn3Msgs = [
        prunedTurn2Msgs[0],
        { role: "user", content: "[Conversation summary after /compact: refactored auth validator]" },
        { role: "assistant", content: "Understood, ready for next step." },
        { role: "user", content: "Run linter now" },
      ];
      const r3 = await executor.execute({
        model: "gemini-4-neon",
        body: { messages: compactedTurn3Msgs, tools: structuredClone(tools), _handshakeDelayMs: 0, _turnSettleMs: 0 },
        stream: false,
        credentials: { connectionId: "conn-res", apiKey: VALID_COOKIE },
        explicitSessionId: null,
      });
      expect(r3.response.headers.get("x-9router-gemini-session-mode")).toBe("full");
      expect(aid0Cids[2]).toBeNull();
    });
  });

  describe("2. Smart Handoff Compaction & <active_task_anchor> (contextOptimizer.js)", () => {
    it("leaves conversations under threshold 100% untouched", () => {
      const shortMsgs = [
        { role: "user", content: "Fix bug in src/index.js" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"src/index.js"}' } }],
        },
        { role: "tool", tool_call_id: "c1", content: "const x = 1;" },
      ];
      const res = compactHandoffMessages(shortMsgs);
      expect(res.compacted).toBe(false);
      expect(res.messages).toBe(shortMsgs);
      expect(res.stats).toEqual({ supersededReads: 0, truncatedTools: 0, charsSaved: 0 });
    });

    it("deduplicates stale file reads, truncates oversized older tool logs keeping head+tail, protects user & recent 8 messages, and builds <active_task_anchor>", () => {
      const staleAuthReadContent = `// OLD STALE AUTH FILE\n${"const oldLine = true;\n".repeat(900)}`;
      const latestAuthReadContent = `// LATEST UPDATED AUTH FILE\nexport function verifyToken() { return true; }`;
      const hugeBashOutput = `TEST_SUITE_HEADER_START\n${"line of verbose test log...\n".repeat(800)}\nFINAL_ERROR_SUMMARY: 1 assertion failed at line 42`;

      const longConversation = [
        { role: "system", content: "System instructions" },
        { role: "user", content: "Fix JWT refresh race condition in src/auth.js and verify tests\n\n[Client protocol reminder: active]" },
        // Old read of src/auth.js (will be superseded by later edit + re-read!)
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "tc_old_read", type: "function", function: { name: "read_file", arguments: '{"filePath":"./src\\\\auth.js"}' } }],
        },
        { role: "tool", tool_call_id: "tc_old_read", content: staleAuthReadContent },
        // Old oversized bash output (not a file read -> truncated keeping head + tail!)
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "tc_old_bash", type: "function", function: { name: "bash", arguments: '{"cmd":"npm test"}' } }],
        },
        { role: "tool", tool_call_id: "tc_old_bash", content: hugeBashOutput },
        // Old read of src/config.js (never re-read -> NOT superseded, only inspected!)
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "tc_cfg_read", type: "function", function: { name: "view_file", arguments: '{"path":"src/config.js"}' } }],
        },
        { role: "tool", tool_call_id: "tc_cfg_read", content: "export const TIMEOUT = 5000;" },
      ];

      // Pad middle turns so recentBoundary (length - 8) sits well after index 7 AND total > 36,000 chars
      for (let i = 0; i < 6; i += 1) {
        longConversation.push(
          { role: "user", content: `User checkpoint note ${i}: keep going (${"a".repeat(500)})` },
          { role: "assistant", content: `Acknowledged checkpoint ${i}.` }
        );
      }

      // Recent turns (inside last 8 messages -> protected 100% verbatim!)
      longConversation.push(
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "tc_edit_auth", type: "function", function: { name: "edit_file", arguments: '{"path":"src/auth.js"}' } }],
        },
        { role: "tool", tool_call_id: "tc_edit_auth", content: "Successfully updated src/auth.js" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "tc_new_read", type: "function", function: { name: "read_file", arguments: '{"path":"src/auth.js"}' } }],
        },
        { role: "tool", tool_call_id: "tc_new_read", content: latestAuthReadContent },
        { role: "user", content: "Great, now summarize what changed." }
      );

      expect(JSON.stringify(longConversation).length).toBeGreaterThan(
        DEFAULT_HANDOFF_COMPACT_THRESHOLD_CHARS
      );

      const compacted = compactHandoffMessages(longConversation);
      expect(compacted.compacted).toBe(true);
      expect(compacted.stats.supersededReads).toBe(1);
      expect(compacted.stats.truncatedTools).toBe(1);
      expect(compacted.stats.charsSaved).toBeGreaterThan(25000);

      // 1. Old read of src/auth.js was superseded
      expect(compacted.messages[3].content).toContain('Superseded earlier read of "src/auth.js"');
      // 2. Old huge bash output kept both head and tail error summary
      expect(compacted.messages[5].content).toContain("TEST_SUITE_HEADER_START");
      expect(compacted.messages[5].content).toContain("chars omitted from older tool output");
      expect(compacted.messages[5].content).toContain("FINAL_ERROR_SUMMARY: 1 assertion failed at line 42");
      // 3. User messages and latest read inside recent 8 turns were NOT touched
      expect(compacted.messages[1]).toBe(longConversation[1]);
      expect(compacted.messages[compacted.messages.length - 2].content).toBe(latestAuthReadContent);

      // 4. <active_task_anchor> captures goal, modified files, inspected files, and latest step
      const anchor = buildActiveTaskAnchor(longConversation);
      expect(anchor).toContain("<active_task_anchor>");
      expect(anchor).toContain("Original request: Fix JWT refresh race condition in src/auth.js and verify tests");
      expect(anchor).toContain("Files modified in this session: src/auth.js");
      expect(anchor).toContain("Recent files inspected: src/config.js");
      expect(anchor).toContain("Latest completed step: read_file (src/auth.js)");
      expect(anchor).toContain("</active_task_anchor>");
    });

    it("compacts oversized older assistant tool_calls.function.arguments before recentBoundary", () => {
      const hugeCode = "export const line = 'x';\n".repeat(400);
      const msgs = [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "Write app.js" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_big_write",
              type: "function",
              function: {
                name: "write",
                arguments: JSON.stringify({ filePath: "src/app.js", content: hugeCode }),
              },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_big_write", content: "OK" },
        { role: "user", content: "Step 2" },
        { role: "assistant", content: "Done 2" },
        { role: "user", content: "Step 3" },
        { role: "assistant", content: "Done 3" },
        { role: "user", content: "Step 4" },
      ];
      const res = compactHandoffMessages(msgs, {
        thresholdChars: 500,
        recentTurnsKeep: 4,
        oldToolMaxChars: 500,
        oldToolEdgeChars: 200,
      });
      expect(res.compacted).toBe(true);
      expect(res.stats.truncatedTools).toBe(1);
      const compactedArgs = JSON.parse(res.messages[2].tool_calls[0].function.arguments);
      expect(compactedArgs._compacted).toBe(true);
      expect(compactedArgs.tool).toBe("write");
      expect(compactedArgs.filePath).toBe("src/app.js");
      expect(compactedArgs.omittedChars).toBeGreaterThan(1000);
    });
  });

  describe("3. Disk Persistence for sessionStore (12h TTL & Zero Sensitive Data)", () => {
    it("persists session metadata atomically to disk, reloads across RAM resets, excludes prompt/cookie text, and drops entries older than 12h", () => {
      expect(SESSION_TTL_MS).toBe(12 * 60 * 60 * 1000);

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gweb-sess-test-"));
      tempDirs.push(tmpDir);
      const persistFile = path.join(tmpDir, "gemini-web-sessions.json");

      configureSessionStorePersistenceForTests(persistFile);

      const secretPromptBody = {
        messages: [{ role: "user", content: "SUPER_SECRET_PROMPT_CONTENT_DO_NOT_SAVE_TO_DISK" }],
      };

      saveConversationState("sess-persist-1", {
        connectionId: "acc-pro-1",
        cid: "c_disk_101",
        rid: "r_disk_101",
        rcid: "rc_disk_101",
        model: "gemini-4-neon",
        turnIndex: 5,
        sentNonSystemCount: 9,
        sentNonSystemHash: "hash_exact_9",
        sentSkeletonHash: "hash_skel_9",
        systemHash: "hash_sys_1",
        toolsHash: "hash_tools_1",
        toolNonce: "nonce99",
        answeredModelId: "e6fa609c3fa255c0",
        answeredModelName: "4 Neon",
        fallbackBody: secretPromptBody,
      });

      expect(flushSessionStoreToDisk()).toBe(true);
      expect(fs.existsSync(persistFile)).toBe(true);

      // Verify zero raw prompt or cookie content on disk
      const rawDiskJson = fs.readFileSync(persistFile, "utf8");
      expect(rawDiskJson).not.toContain("SUPER_SECRET_PROMPT_CONTENT_DO_NOT_SAVE_TO_DISK");
      expect(rawDiskJson).not.toContain("__Secure-1PSID");

      // Simulate server restart: clear in-memory Map while keeping persistence path
      resetSessionStoreForTests();

      expect(getPinnedConnectionId("sess-persist-1")).toBe("acc-pro-1");
      const reloaded = getConversationState("sess-persist-1", "acc-pro-1", "gemini-4-neon");
      expect(reloaded).toMatchObject({
        cid: "c_disk_101",
        rid: "r_disk_101",
        rcid: "rc_disk_101",
        turnIndex: 5,
        sentNonSystemCount: 9,
        sentNonSystemHash: "hash_exact_9",
        sentSkeletonHash: "hash_skel_9",
        toolNonce: "nonce99",
        answeredModelName: "4 Neon",
      });

      // Verify entries older than 12h TTL are dropped on reload
      const parsedDisk = JSON.parse(rawDiskJson);
      const expiredAt = Date.now() - SESSION_TTL_MS - 5000;
      parsedDisk.sessions[0].updatedAt = expiredAt;
      parsedDisk.sessions[0].byConnection["acc-pro-1"].updatedAt = expiredAt;
      fs.writeFileSync(persistFile, JSON.stringify(parsedDisk), "utf8");

      resetSessionStoreForTests();
      expect(getConversationState("sess-persist-1", "acc-pro-1", "gemini-4-neon")).toBeNull();
    });
  });

  describe("4. 1x Malformed <tool> JSON Auto-Repair & Periodic Goal Anchor", () => {
    it("auto-repairs malformed/truncated <tool> JSON in the same cid on first failure and falls back safely if repair also fails", async () => {
      const requestedTools = [
        {
          type: "function",
          function: {
            name: "edit_file",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        },
      ];

      expect(
        hasMalformedToolBlock('<tool>{"name":"edit_file","arguments":{"path":"a.js", broken', requestedTools)
      ).toBe(true);
      expect(
        hasMalformedToolBlock('<tool>{"name":"edit_file","arguments":{"path":"a.js"}}</tool>', requestedTools)
      ).toBe(false);
      expect(hasMalformedToolBlock("Plain text answer without tool tags.", requestedTools)).toBe(false);

      const aid0Cids = [];
      let capturedNonce = "";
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
          return new Response('18\n[[0,["c","sid_rep"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_rep" },
          });
        }
        if (url.includes("AID=0") && options.method === "POST") {
          const pb = Buffer.from(new URLSearchParams(options.body).get("req0___data__"), "base64");
          aid0Cids.push(pbWalkText(pb, [1, 8, 5, 1, 72, 1]));
          return new Response("8\n[1,1,7]", { status: 200 });
        }
        if (url.includes("AID=2") && options.method === "POST") {
          const pb = Buffer.from(new URLSearchParams(options.body).get("req0___data__"), "base64");
          const promptText = pbWalkText(pb, [2, 9, 1]) || "";
          const m = /"_nonce":\s*"([^"]+)"/.exec(promptText);
          if (!capturedNonce && m) capturedNonce = m[1];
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
                let frame;
                if (rpcCall === 1) {
                  // Initial reply has truncated <tool> JSON
                  frame = buildReplyFrameBase64({
                    thought: "Editing src/a.js",
                    text: '<tool>{"name":"edit_file","arguments":{"path":"src/a.js", broken_json',
                    cid: "c_repair_1",
                    rid: "r_repair_1",
                    rcid: "rc_repair_1",
                    complete: true,
                  });
                } else if (rpcCall === 2) {
                  // 1x Repair reply emits valid <tool> JSON in the same cid!
                  frame = buildReplyFrameBase64({
                    text: `<tool>{"name":"edit_file","arguments":{"path":"src/a.js"},"_nonce":"${capturedNonce}"}</tool>`,
                    cid: "c_repair_1",
                    rid: "r_repair_2",
                    rcid: "rc_repair_2",
                    complete: true,
                  });
                } else {
                  // Subsequent fail-safe test: both initial and repair emit broken JSON
                  frame = buildReplyFrameBase64({
                    text: "<tool>{still_broken",
                    cid: "c_broken_2",
                    rid: `r_b_${rpcCall}`,
                    rcid: `rc_b_${rpcCall}`,
                    complete: true,
                  });
                }
                ctrl.enqueue(new TextEncoder().encode(wrapWireFrames([frame])));
                ctrl.close();
              },
            }),
            { status: 200 }
          );
        }
        return new Response("8\n[1,1,7]", { status: 200 });
      });

      const executor = new GeminiWebExecutor();

      // Case A: Broken <tool> repaired on 1x retry in same cid="c_repair_1"
      const repairedRes = await executor.execute({
        model: "gemini-4-neon",
        body: {
          messages: [{ role: "user", content: "Edit src/a.js" }],
          tools: structuredClone(requestedTools),
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-repair", apiKey: VALID_COOKIE },
        explicitSessionId: "sess-repair-1",
      });

      expect(repairedRes.response.status).toBe(200);
      expect(repairedRes.response.headers.get("x-9router-gemini-tool-repaired")).toBe("1");
      expect(aid0Cids).toEqual([null, "c_repair_1"]);
      const repairedJson = await repairedRes.response.json();
      expect(repairedJson.choices[0].finish_reason).toBe("tool_calls");
      expect(repairedJson.choices[0].message.tool_calls[0].function).toEqual({
        name: "edit_file",
        arguments: '{"path":"src/a.js"}',
      });
      expect(repairedJson.choices[0].message.reasoning_content).toBe("Editing src/a.js");

      // Case B: When repair attempt also fails to parse, fail-safe returns HTTP 200 without leaking raw <tool> JSON (never 500!)
      const unrepairableRes = await executor.execute({
        model: "gemini-4-neon",
        body: {
          messages: [{ role: "user", content: "Trigger unrepairable tool output" }],
          tools: structuredClone(requestedTools),
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-repair", apiKey: VALID_COOKIE },
        explicitSessionId: "sess-repair-2",
      });

      expect(unrepairableRes.response.status).toBe(200);
      expect(unrepairableRes.response.headers.get("x-9router-gemini-tool-repaired")).toBeNull();
      const fallbackJson = await unrepairableRes.response.json();
      expect(fallbackJson.choices[0].finish_reason).toBe("stop");
      expect(fallbackJson.choices[0].message.content).not.toContain("<tool");
      expect(fallbackJson.choices[0].message.content).toContain("Phản hồi gọi công cụ bị cắt dở hoặc không hợp lệ");
    });

    it("injects Periodic Goal Anchor on every 12th delta turn (turnIndex 11 -> 12) and omits it on intermediate delta turns", async () => {
      expect(PERIODIC_ANCHOR_INTERVAL).toBe(12);
      expect(
        extractSessionGoalSummary([
          { role: "user", content: "Implement OAuth PKCE flow across client and server" },
        ])
      ).toBe("Implement OAuth PKCE flow across client and server");

      const promptWithAnchor = buildGeminiDeltaPrompt(
        [{ role: "user", content: "Continue with step 12" }],
        { goalAnchor: "Implement OAuth PKCE flow" }
      );
      expect(promptWithAnchor).toContain("[Session goal anchor: Implement OAuth PKCE flow");

      const capturedPrompts = [];
      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildOtAQ7bResponse(), { status: 200 });
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_ga"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_ga" },
          });
        }
        if (url.includes("AID=2") && options.method === "POST") {
          const pb = Buffer.from(new URLSearchParams(options.body).get("req0___data__"), "base64");
          capturedPrompts.push(pbWalkText(pb, [2, 9, 1]) || "");
          return new Response("8\n[1,2,7]", { status: 200 });
        }
        if (url.includes("RID=rpc")) {
          const frame = buildReplyFrameBase64({
            text: "Done",
            cid: "c_anchor_1",
            rid: "r_anchor_1",
            rcid: "rc_anchor_1",
            complete: true,
          });
          return new Response(wrapWireFrames([frame]), { status: 200 });
        }
        return new Response("8\n[1,1,7]", { status: 200 });
      });

      const baseMessages = [{ role: "user", content: "Migrate database schema to PostgreSQL 17" }];
      const systemHash = computeSystemFingerprint(baseMessages);
      const toolsHash = "306130613061306130613061"; // placeholder overridden below via real turn 1

      const executor = new GeminiWebExecutor();

      // Turn 1 (turnIndex = 1)
      await executor.execute({
        model: "gemini-4-neon",
        body: { messages: baseMessages, _handshakeDelayMs: 0, _turnSettleMs: 0 },
        stream: false,
        credentials: { connectionId: "conn-ga", apiKey: VALID_COOKIE },
        explicitSessionId: "sess-goal-anchor",
      });

      // Turn 2 (turnIndex 1 -> 2): must NOT inject goal anchor
      const turn2Messages = [
        ...baseMessages,
        { role: "assistant", content: "Done" },
        { role: "user", content: "Add migration 002" },
      ];
      await executor.execute({
        model: "gemini-4-neon",
        body: { messages: turn2Messages, _handshakeDelayMs: 0, _turnSettleMs: 0 },
        stream: false,
        credentials: { connectionId: "conn-ga", apiKey: VALID_COOKIE },
        explicitSessionId: "sess-goal-anchor",
      });
      expect(capturedPrompts[1]).toBe("Add migration 002");
      expect(capturedPrompts[1]).not.toContain("[Session goal anchor:");

      // Simulate session reaching turnIndex = 11 -> next delta turn is Turn 12!
      const saved = getConversationState("sess-goal-anchor", "conn-ga", "gemini-4-neon");
      expect(saved.systemHash).toBe(systemHash);
      expect(toolsHash).toBeTruthy();
      saveConversationState("sess-goal-anchor", {
        ...saved,
        turnIndex: 11,
      });

      const turn12Messages = [
        ...turn2Messages,
        { role: "assistant", content: "Done" },
        { role: "user", content: "Verify foreign key indexes" },
      ];
      const r12 = await executor.execute({
        model: "gemini-4-neon",
        body: { messages: turn12Messages, _handshakeDelayMs: 0, _turnSettleMs: 0 },
        stream: false,
        credentials: { connectionId: "conn-ga", apiKey: VALID_COOKIE },
        explicitSessionId: "sess-goal-anchor",
      });
      expect(r12.response.headers.get("x-9router-gemini-session-mode")).toBe("delta");
      expect(capturedPrompts[2]).toContain("Verify foreign key indexes");
      expect(capturedPrompts[2]).toContain(
        "[Session goal anchor: Migrate database schema to PostgreSQL 17"
      );
    });
  });
});
