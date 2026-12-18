import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("@/models", () => ({
  getProviderConnections: vi.fn(async () => []),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => ({})),
  getProviderConnections: vi.fn(async () => []),
}));

vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => null),
}));

import { getProviderConnections } from "@/models";
import { getSettings as getLocalDbSettings } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import {
  buildProcessSessionSetup,
  pbFields,
  pbWalk,
} from "../../open-sse/executors/gemini-web/protobuf.js";
import {
  beginAccountTurn,
  deleteGeminiConversation,
  getOrCreateAccountState,
  listGeminiConversations,
  resetAccountStatesForTests,
} from "../../open-sse/executors/gemini-web/accountState.js";
import {
  resetGeminiHttpDispatchersForTests,
  setGeminiWebFetchForTests,
} from "../../open-sse/executors/gemini-web/httpClient.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import {
  ACCOUNT_STATUS_AVAILABLE,
  resolveProcessSessionMode,
} from "../../open-sse/executors/gemini-web/protocol.js";
import {
  claimPendingDeletes,
  clearConnectionConversationState,
  clearConversationState,
  clearPendingDeletesForTests,
  collectTrackedConversationHandles,
  configureSessionStorePersistenceForTests,
  enqueuePendingDelete,
  flushSessionStoreToDisk,
  getConversationState,
  ONE_SHOT_IDLE_TTL_MS,
  peekPendingDeletes,
  resetSessionStoreForTests,
  saveConversationState,
  SESSION_TTL_MS,
} from "../../open-sse/executors/gemini-web/sessionStore.js";
import {
  runCleanupPass,
  scheduleImmediateCidCleanup,
  stopCleanupSweeper,
} from "../../open-sse/executors/gemini-web/sessionCleanup.js";
import { runGeminiWebChatTurn } from "../../open-sse/executors/gemini-web/webChannel.js";
import { GeminiWebExecutor } from "../../open-sse/executors/gemini-web.js";
import { POST as cleanupSessionsPOST } from "../../src/app/api/providers/[id]/cleanup-sessions/route.js";
import { pbInt, pbMessage, pbString } from "../../open-sse/executors/gemini-web/protobuf.js";

const VALID_COOKIE = "__Secure-1PSID=psid_clean; SAPISID=sapisid_clean; __Secure-1PSIDTS=sidts_clean";

function buildAppPageHtml(snlm0e = "AJv_snlm0e_tok") {
  return `<html><script>window.WIZ_global_data = {"SNlM0e":"${snlm0e}","FdrFJe":"-123","cfb2h":"boq_gemini-web-uiserver_20261128.01_p0","oPEP7c":"dev@example.com","PI9WOb":"CAMS_tok","d2zJAe":"AIza_tok","Lz8rbb":true};</script></html>`;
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

function decodeProcessSessionSetupBytes(rawBody) {
  let buf;
  if (Buffer.isBuffer(rawBody)) {
    buf = rawBody;
  } else {
    const str = String(rawBody || "");
    const params = new URLSearchParams(str);
    const b64 = params.get("req0___data__");
    buf = b64 ? Buffer.from(b64, "base64") : Buffer.from(str);
  }
  const inner = pbWalk(buf, [1, 8, 5, 1]);
  return Array.from(pbFields(inner), ([fieldNumber, wire, value]) => ({
    fieldNumber,
    wire,
    value: wire === 0 ? Number(value) : value,
  }));
}

describe("Gemini Web Session Cleanup & Native Temporary Chat", () => {
  let tempDirs = [];

  beforeEach(() => {
    configureSessionStorePersistenceForTests(undefined);
    resetSessionStoreForTests();
    clearPendingDeletesForTests();
    resetAccountStatesForTests();
    resetGeminiHttpDispatchersForTests();
    stopCleanupSweeper();
    vi.mocked(getProviderConnections).mockResolvedValue([]);
    vi.mocked(getLocalDbSettings).mockReset();
    vi.mocked(getLocalDbSettings).mockResolvedValue({});
    vi.mocked(resolveConnectionProxyConfig).mockReset();
    vi.mocked(resolveConnectionProxyConfig).mockResolvedValue(null);
  });

  afterEach(() => {
    stopCleanupSweeper();
    configureSessionStorePersistenceForTests(undefined);
    resetSessionStoreForTests();
    clearPendingDeletesForTests();
    resetGeminiHttpDispatchersForTests();
    vi.restoreAllMocks();
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tempDirs = [];
  });

  describe("1. Protobuf Temporary Chat Flag (f46=1) & Model/Thinking Fields (f80/f81)", () => {
    it("encodes f46=1 between f28 and f50 when temporary=true and no cid", () => {
      const buf = buildProcessSessionSetup({
        requestUuid: "req-temp-1",
        temporary: true,
      });
      const innerFields = decodeProcessSessionSetupBytes(buf);
      const numbers = innerFields.map((f) => f.fieldNumber);
      const idx28 = numbers.indexOf(28);
      const idx46 = numbers.indexOf(46);
      const idx50 = numbers.indexOf(50);

      expect(idx28).toBeGreaterThan(-1);
      expect(idx46).toBeGreaterThan(idx28);
      expect(idx50).toBeGreaterThan(idx46);
      expect(innerFields[idx46].value).toBe(1);
      expect(numbers.includes(45)).toBe(false);
    });

    it("omits f46 when temporary=false or when conversation.cid is present", () => {
      const nonTemp = decodeProcessSessionSetupBytes(
        buildProcessSessionSetup({ requestUuid: "req-normal", temporary: false })
      );
      expect(nonTemp.some((f) => f.fieldNumber === 46)).toBe(false);

      const contTemp = decodeProcessSessionSetupBytes(
        buildProcessSessionSetup({
          requestUuid: "req-cont",
          temporary: true,
          conversation: { cid: "c_existing_1" },
        })
      );
      expect(contTemp.some((f) => f.fieldNumber === 46)).toBe(false);
    });

    it("falls back from temporary=true to temporary=false on 504 firstResponseTimeoutMs and flags shouldCleanupCid", async () => {
      const state = getOrCreateAccountState("conn-temp-504", VALID_COOKIE);
      state.snlm0e = "AJv_504";
      state.sid = "-504";
      state.apiKey = "AIza_504";
      state.serverToken = "CAMS_504";

      const seenTempFlags = [];
      let pollCall = 0;

      setGeminiWebFetchForTests(async (url, options = {}) => {
        const strUrl = String(url);
        if (strUrl.includes("processSession") && options.body === "count=0") {
          return new Response('[[0,["c","SID_504","0",8]]]', {
            status: 200,
            headers: { "x-http-session-id": "gsid_504" },
          });
        }
        if (strUrl.includes("RID=rpc") && options.method === "GET") {
          pollCall += 1;
          if (pollCall === 1) {
            return new Response(
              new ReadableStream({
                start(controller) {
                  options.signal?.addEventListener("abort", () => {
                    try { controller.close(); } catch { /* ignore */ }
                  });
                },
              }),
              { status: 200 }
            );
          }
          return new Response(
            wrapWireFrames([
              buildReplyFrameBase64({
                cid: "c_temp_504_rec",
                rid: "r_504",
                rcid: "rc_504",
                text: "Recovered after 504",
                complete: true,
              }),
            ]),
            { status: 200 }
          );
        }
        if (strUrl.includes("AID=0")) {
          const inner = decodeProcessSessionSetupBytes(options.body);
          seenTempFlags.push(inner.some((f) => f.fieldNumber === 46 && f.value === 1));
          return new Response("2\n[]", { status: 200 });
        }
        if (strUrl.includes("AID=2")) {
          return new Response("[[2,[]]]", { status: 200 });
        }
        return new Response("[]", { status: 200 });
      });

      const events = [];
      for await (const ev of runGeminiWebChatTurn({
        state,
        prompt: "hi",
        model: "gemini-3.8-flash",
        temporary: true,
        firstResponseTimeoutMs: 35,
        streamTimeoutMs: 5000,
        softRetries: 0,
        handshakeDelayMs: 0,
        turnSettleMs: 0,
      })) {
        events.push(ev);
      }

      expect(seenTempFlags).toEqual([true, false]);
      expect(events.filter((e) => e.type === "text").map((e) => e.delta).join("")).toBe("Recovered after 504");
      expect(events.find((e) => e.type === "ids")).toMatchObject({
        ids: { cid: "c_temp_504_rec" },
        shouldCleanupCid: true,
      });
    });

    it("encodes Hydrogen (1), Neon (3), Carbon (8) in f80 and Low/Medium/High (1/4/2) in f81 with f69=1, f97=1", () => {
      const cases = [
        { model: "56fdd199312815e2", expectedMode: 1, level: 1 }, // Hydrogen + Low
        { model: "e6fa609c3fa255c0", expectedMode: 3, level: 4 }, // Neon + Medium
        { model: "95a4c0abcba24364", expectedMode: 8, level: 2 }, // Carbon + High
      ];
      const fakeModels = {
        "56fdd199312815e2": { id: "56fdd199312815e2", mode: 1, family: "flash", available: true },
        e6fa609c3fa255c0: { id: "e6fa609c3fa255c0", mode: 3, family: "pro", available: true },
        "95a4c0abcba24364": { id: "95a4c0abcba24364", mode: 8, family: "pro", available: true },
      };

      for (const tc of cases) {
        const mode = resolveProcessSessionMode(tc.model, fakeModels);
        expect(mode).toBe(tc.expectedMode);
        const buf = buildProcessSessionSetup({
          requestUuid: `req-${tc.expectedMode}-${tc.level}`,
          clientModelId: tc.model,
          mode,
          thinkingLevelId: tc.level,
        });
        const fields = new Map(decodeProcessSessionSetupBytes(buf).map((f) => [f.fieldNumber, f.value]));
        expect(fields.get(69)).toBe(1);
        expect(fields.has(79)).toBe(false);
        expect(fields.get(80)).toBe(tc.expectedMode);
        expect(fields.get(81)).toBe(tc.level);
        expect(fields.get(97)).toBe(1);
      }

      expect(getCapabilitiesForModel("gemini-web", "56fdd199312815e2").reasoning).toBe(true);
      expect(getCapabilitiesForModel("gemini-web", "e6fa609c3fa255c0").reasoning).toBe(true);
      expect(getCapabilitiesForModel("gemini-web", "gemini-image").reasoning).toBe(false);
    });
  });

  describe("2. WebChannel Temporary Chat Auto-Fallback", () => {
    it("falls back once from temporary=true to temporary=false and flags shouldCleanupCid=true on refusal", async () => {
      const state = getOrCreateAccountState("conn-fallback", VALID_COOKIE);
      state.snlm0e = "AJv_tok";
      state.sid = "-123";
      state.apiKey = "AIza_tok";
      state.serverToken = "CAMS_tok";

      const seenSetupTemporary = [];
      let pollRound = 0;

      setGeminiWebFetchForTests(async (url, options = {}) => {
        const strUrl = String(url);
        if (strUrl.includes("processSession") && options.body === "count=0") {
          return new Response('[[0,["c","SID_fb","0",8]]]', {
            status: 200,
            headers: { "x-http-session-id": "gsid_fb" },
          });
        }
        if (strUrl.includes("processSession") && options.method === "GET") {
          const isSecondRun = pollRound >= 1;
          pollRound += 1;
          if (!isSecondRun) {
            return new Response('7\n[[0,[]]]', {
              status: 200,
            });
          }
          const wire = wrapWireFrames([
            buildReplyFrameBase64({
              cid: "c_fallback_created",
              rid: "r_fb_1",
              rcid: "rc_fb_1",
              text: "Recovered reply",
              complete: true,
            }),
          ]);
          return new Response(wire, {
            status: 200,
          });
        }
        if (strUrl.includes("AID=0")) {
          const innerFields = decodeProcessSessionSetupBytes(options.body);
          seenSetupTemporary.push(innerFields.some((f) => f.fieldNumber === 46 && f.value === 1));
          return new Response("2\n[]", { status: 200 });
        }
        if (strUrl.includes("AID=2")) {
          if (seenSetupTemporary.length === 1) {
            // Simulate temporary-chat refusal on first turn via BardErrorInfo 1050
            return new Response('["BardErrorInfo",[1050]]', { status: 200 });
          }
          return new Response("[[2,[]]]", { status: 200 });
        }
        return new Response("[]", { status: 200 });
      });

      const events = [];
      for await (const ev of runGeminiWebChatTurn({
        state,
        prompt: "hi",
        model: "gemini-3.8-flash",
        temporary: true,
        softRetries: 0,
        handshakeDelayMs: 0,
        turnSettleMs: 0,
      })) {
        events.push(ev);
      }

      expect(seenSetupTemporary).toEqual([true, false]);
      const text = events
        .filter((e) => e.type === "text")
        .map((e) => e.delta)
        .join("");
      expect(text).toBe("Recovered reply");
      const idsEvent = events.find((e) => e.type === "ids");
      expect(idsEvent).toBeDefined();
      expect(idsEvent.ids.cid).toBe("c_fallback_created");
      expect(idsEvent.shouldCleanupCid).toBe(true);
    });
  });

  describe("3. BatchExecute Delete (GzXR5e) & List (MaZiqc)", () => {
    it("sends GzXR5e delete RPC with snlm0e, SAPISIDHASH, and refreshes once on 401", async () => {
      const state = getOrCreateAccountState("conn-rpc", VALID_COOKIE);
      state.snlm0e = "old_snlm0e";
      state.sid = "-999";

      const calls = [];
      setGeminiWebFetchForTests(async (url, options = {}) => {
        const strUrl = String(url);
        calls.push({ url: strUrl, method: options.method, headers: options.headers, body: options.body });
        if (strUrl.includes("rpcids=GzXR5e")) {
          const authRetries = calls.filter((c) => c.url.includes("rpcids=GzXR5e")).length;
          if (authRetries === 1) {
            return new Response("Unauthorized", { status: 401 });
          }
          return new Response(`)]}'\n\n[[["wrb.fr","GzXR5e","[]"]]]`, { status: 200 });
        }
        if (strUrl.includes("/app")) {
          return new Response(buildAppPageHtml("fresh_snlm0e"), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      });

      const skipped = await deleteGeminiConversation(state, "not_a_cid");
      expect(skipped).toMatchObject({ ok: true, skipped: true });
      expect(calls).toHaveLength(0);

      const deleted = await deleteGeminiConversation(state, "c_del_001");
      expect(deleted).toMatchObject({ ok: true, cid: "c_del_001", status: 200 });
      expect(calls.filter((c) => c.url.includes("rpcids=GzXR5e"))).toHaveLength(2);
      expect(calls.filter((c) => c.url.includes("/app"))).toHaveLength(1);

      const secondRpcCall = calls.filter((c) => c.url.includes("rpcids=GzXR5e"))[1];
      const params = new URLSearchParams(String(secondRpcCall.body));
      expect(params.get("at")).toBe("fresh_snlm0e");
      expect(params.get("f.req")).toBe(JSON.stringify([[["GzXR5e", '["c_del_001"]', null, "generic"]]]));
      expect(secondRpcCall.headers.authorization).toMatch(/^SAPISIDHASH /);
      expect(secondRpcCall.headers["x-same-domain"]).toBe("1");
    });

    it("lists recent conversations via MaZiqc batchexecute RPC", async () => {
      const state = getOrCreateAccountState("conn-list", VALID_COOKIE);
      state.snlm0e = "tok_list";

      setGeminiWebFetchForTests(async () => {
        const inner = [
          [
            ["c_111aaa", "First conversation"],
            ["c_222bbb", "Second conversation"],
          ],
        ];
        return new Response(`)]}'\n${JSON.stringify([["wrb.fr", "MaZiqc", JSON.stringify(inner)]])}`, {
          status: 200,
        });
      });

      const result = await listGeminiConversations(state, { limit: 10 });
      expect(result.ok).toBe(true);
      expect(result.conversations).toEqual([
        { cid: "c_222bbb", title: "Second conversation" },
        { cid: "c_111aaa", title: "First conversation" },
      ]);
    });
  });

  describe("4. sessionStore Cleanup Queue, One-Shot TTL & Persistence", () => {
    it("enqueues superseded & cleared cids, preserves shared dual-key cids until last key clears, and enforces 15m idle TTL", () => {
      const sharedFallbackBody = { messages: [{ role: "user", content: "Unique first prompt" }] };
      saveConversationState("sess-dual", {
        connectionId: "acc-1",
        cid: "c_shared_1",
        rid: "r1",
        rcid: "rc1",
        model: "gemini-3.8-flash",
        turnIndex: 2,
        isExplicitSession: true,
        fallbackBody: sharedFallbackBody,
      });

      // Deleting only the fallback key keeps cid tracked via explicit key -> NOT enqueued yet
      clearConnectionConversationState("different-key", "acc-1", sharedFallbackBody);
      expect(peekPendingDeletes()).toHaveLength(0);

      // Overwriting explicit key with a new cid -> old cid no longer tracked -> enqueued as superseded
      saveConversationState("sess-dual", {
        connectionId: "acc-1",
        cid: "c_shared_2",
        rid: "r2",
        rcid: "rc2",
        model: "gemini-3.8-flash",
        turnIndex: 3,
        isExplicitSession: true,
      });
      expect(peekPendingDeletes().map((i) => i.cid)).toContain("c_shared_1");

      // Clearing explicit session enqueues c_shared_2 as cleared
      clearConversationState("sess-dual");
      expect(peekPendingDeletes().map((i) => i.cid)).toContain("c_shared_2");

      // One-shot idle TTL (15m) vs multi-turn TTL (12h)
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now - ONE_SHOT_IDLE_TTL_MS - 5000);
      saveConversationState("sess-one-shot", {
        connectionId: "acc-1",
        cid: "c_oneshot_expired",
        rid: "r_o1",
        rcid: "rc_o1",
        model: "gemini-3.8-flash",
        turnIndex: 1,
        isExplicitSession: false,
      });
      saveConversationState("sess-multiturn-alive", {
        connectionId: "acc-1",
        cid: "c_multiturn_alive",
        rid: "r_m1",
        rcid: "rc_m1",
        model: "gemini-3.8-flash",
        turnIndex: 2,
        isExplicitSession: false,
      });

      vi.spyOn(Date, "now").mockReturnValue(now);
      expect(ONE_SHOT_IDLE_TTL_MS).toBe(15 * 60 * 1000);
      expect(SESSION_TTL_MS).toBe(12 * 60 * 60 * 1000);
      expect(getConversationState("sess-one-shot", "acc-1", "gemini-3.8-flash")).toBeNull();
      expect(peekPendingDeletes().map((i) => i.cid)).toContain("c_oneshot_expired");
      expect(getConversationState("sess-multiturn-alive", "acc-1", "gemini-3.8-flash")?.cid).toBe(
        "c_multiturn_alive"
      );
    });

    it("persists and restores pendingDeletes queue across restart without leaking cookies", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gweb-cleanup-persist-"));
      tempDirs.push(tmpDir);
      const persistFile = path.join(tmpDir, "gemini-web-sessions.json");
      configureSessionStorePersistenceForTests(persistFile);

      enqueuePendingDelete({
        cid: "c_persist_del_1",
        connectionId: "acc-persist",
        authUser: "2",
        reason: "superseded",
      });
      expect(flushSessionStoreToDisk()).toBe(true);

      const diskText = fs.readFileSync(persistFile, "utf8");
      expect(diskText).toContain("c_persist_del_1");
      expect(diskText).not.toContain("__Secure-1PSID");

      resetSessionStoreForTests();
      const restored = peekPendingDeletes();
      expect(restored).toHaveLength(1);
      expect(restored[0]).toMatchObject({
        cid: "c_persist_del_1",
        connectionId: "acc-persist",
        authUser: "2",
        reason: "superseded",
      });
    });
  });

  describe("5. sessionCleanup Worker & Retries", () => {
    it("drains queue, drops permanent 401/403 and max-attempt failures, prevents concurrent runs, and executes immediate cleanup", async () => {
      const state = getOrCreateAccountState("conn-worker", VALID_COOKIE);
      state.snlm0e = "tok_worker";

      enqueuePendingDelete({ cid: "c_ok_1", connectionId: "conn-worker", reason: "stale" });
      enqueuePendingDelete({ cid: "c_perm_403", connectionId: "conn-worker", reason: "stale" });
      enqueuePendingDelete({ cid: "c_retry_500", connectionId: "conn-worker", reason: "stale" });

      let rpcMode = "mixed";
      setGeminiWebFetchForTests(async (_url, options = {}) => {
        if (String(_url).includes("/app")) {
          return new Response(buildAppPageHtml("tok_worker"), { status: 200 });
        }
        const bodyParams = new URLSearchParams(String(options.body));
        const freq = bodyParams.get("f.req") || "";
        if (rpcMode === "slow") {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return new Response(`[[["wrb.fr","GzXR5e","[]"]]]`, { status: 200 });
        }
        if (freq.includes("c_ok_1") || freq.includes("c_immediate_1")) {
          return new Response(`[[["wrb.fr","GzXR5e","[]"]]]`, { status: 200 });
        }
        if (freq.includes("c_perm_403")) {
          return new Response("Forbidden", { status: 403 });
        }
        return new Response("Server Error", { status: 500 });
      });

      const pass1 = await runCleanupPass({ limit: 5, interCallDelayMs: 0 });
      expect(pass1).toMatchObject({ skipped: false, attempted: 3, deleted: 1, failed: 2 });
      // c_ok_1 deleted, c_perm_403 dropped permanently, c_retry_500 remains with attempts=1
      expect(peekPendingDeletes().map((i) => i.cid)).toEqual(["c_retry_500"]);
      expect(peekPendingDeletes()[0].attempts).toBe(1);

      // Attempts 2 and 3 drop c_retry_500 permanently
      await runCleanupPass({ limit: 5, interCallDelayMs: 0 });
      await runCleanupPass({ limit: 5, interCallDelayMs: 0 });
      expect(peekPendingDeletes()).toHaveLength(0);

      // Single-flight lock test
      rpcMode = "slow";
      enqueuePendingDelete({ cid: "c_lock_1", connectionId: "conn-worker", reason: "stale" });
      const firstRun = runCleanupPass({ limit: 5, interCallDelayMs: 0 });
      const concurrentRun = await runCleanupPass({ limit: 5, interCallDelayMs: 0 });
      expect(concurrentRun).toMatchObject({ skipped: true, reason: "already_running" });
      await firstRun;

      // Immediate cleanup helper
      rpcMode = "mixed";
      const imm = await scheduleImmediateCidCleanup({
        cid: "c_immediate_1",
        connectionId: "conn-worker",
        reason: "ephemeral_fallback",
      });
      expect(imm).toMatchObject({ ok: true, cid: "c_immediate_1" });
      expect(claimPendingDeletes(5)).toHaveLength(0);
    });

    it("prunes expired one-shot slots during runCleanupPass, skips when historyCleanupMode='off', and forwards proxyOptions", async () => {
      const state = getOrCreateAccountState("conn-worker-proxy", VALID_COOKIE);
      state.snlm0e = "tok_wp";

      const seenProxies = [];
      const seenDeletedBodies = [];
      setGeminiWebFetchForTests(async (url, options = {}, proxyOpts = null) => {
        if (String(url).includes("/app")) {
          return new Response(buildAppPageHtml("tok_wp"), { status: 200 });
        }
        const bodyParams = new URLSearchParams(String(options.body));
        seenDeletedBodies.push(bodyParams.get("f.req") || "");
        seenProxies.push(proxyOpts);
        return new Response(`[[["wrb.fr","GzXR5e","[]"]]]`, { status: 200 });
      });

      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now - ONE_SHOT_IDLE_TTL_MS - 10_000);
      saveConversationState("sess-prune-idle", {
        connectionId: "conn-worker-proxy",
        cid: "c_pruned_oneshot",
        rid: "r_p1",
        rcid: "rc_p1",
        model: "gemini-3.8-flash",
        turnIndex: 1,
        isExplicitSession: false,
      });
      vi.spyOn(Date, "now").mockReturnValue(now);

      // historyCleanupMode: "off" (and persisted settings = "off") skips pruning & RPC and leaves everything untouched
      const offResult = await runCleanupPass({
        historyCleanupMode: "off",
        interCallDelayMs: 0,
      });
      expect(offResult).toEqual({
        skipped: true,
        reason: "history_cleanup_off",
        attempted: 0,
        deleted: 0,
        failed: 0,
      });
      vi.mocked(getLocalDbSettings).mockResolvedValueOnce({
        providerStrategies: { "gemini-web": { historyCleanup: "off" } },
      });
      const offFromSettingsResult = await runCleanupPass({ interCallDelayMs: 0 });
      expect(offFromSettingsResult).toEqual({
        skipped: true,
        reason: "history_cleanup_off",
        attempted: 0,
        deleted: 0,
        failed: 0,
      });
      expect(seenDeletedBodies).toHaveLength(0);

      // Normal runCleanupPass automatically prunes the expired one-shot slot & deletes via GzXR5e
      const passResult = await runCleanupPass({
        limit: 5,
        interCallDelayMs: 0,
        fallbackProxyOptions: { http: "http://proxy-sweeper:8080" },
      });
      expect(passResult).toMatchObject({ skipped: false, attempted: 1, deleted: 1, failed: 0 });
      expect(seenDeletedBodies[0]).toContain("c_pruned_oneshot");
      expect(seenProxies[0]).toEqual({ http: "http://proxy-sweeper:8080" });

      // scheduleImmediateCidCleanup forwards explicit proxyOptions down to HTTP client
      const customProxy = { http: "http://proxy-imm:3128", strictProxy: true };
      const immProxy = await scheduleImmediateCidCleanup({
        cid: "c_immediate_proxy",
        connectionId: "conn-worker-proxy",
        proxyOptions: customProxy,
      });
      expect(immProxy).toMatchObject({ ok: true, cid: "c_immediate_proxy" });
      expect(seenDeletedBodies[1]).toContain("c_immediate_proxy");
      expect(seenProxies[1]).toEqual(customProxy);
    });
  });

  describe("6. GeminiWebExecutor Integration & Preserved Delta-Sync", () => {
    it("uses temporary=true for ephemeral/auxiliary requests, skips sessionStore, and keeps Delta-Sync intact for real multi-turn chats", async () => {
      const executor = new GeminiWebExecutor();
      const recordedSetupTemporary = [];
      const deletedCids = [];
      let turnCounter = 0;
      let forceRefuseTemp = false;

      setGeminiWebFetchForTests(async (url, options = {}) => {
        const strUrl = String(url);
        if (strUrl.includes("/app")) {
          return new Response(buildAppPageHtml("exec_snlm0e"), { status: 200 });
        }
        if (strUrl.includes("rpcids=otAQ7b")) {
          return new Response(buildOtAQ7bResponse(), { status: 200 });
        }
        if (strUrl.includes("rpcids=GzXR5e")) {
          const bodyParams = new URLSearchParams(String(options.body));
          deletedCids.push(bodyParams.get("f.req"));
          return new Response(`[[["wrb.fr","GzXR5e","[]"]]]`, { status: 200 });
        }
        if (strUrl.includes("processSession") && options.body === "count=0") {
          return new Response('[[0,["c","SID_exec","0",8]]]', {
            status: 200,
            headers: { "x-http-session-id": "gsid_exec" },
          });
        }
        if (strUrl.includes("processSession") && options.method === "GET") {
          turnCounter += 1;
          if (forceRefuseTemp && turnCounter === 4) {
            // First temporary attempt is refused before yielding any content
            return new Response("7\n[[0,[]]]", { status: 200 });
          }
          // Delta follow-up for t1 continues the same conversation c_exec_2
          const cidForTurn = turnCounter === 3 ? "c_exec_2" : `c_exec_${turnCounter}`;
          const wire = wrapWireFrames([
            buildReplyFrameBase64({
              cid: cidForTurn,
              rid: `r_exec_${turnCounter}`,
              rcid: `rc_exec_${turnCounter}`,
              text: `Reply ${turnCounter}`,
              complete: true,
            }),
          ]);
          return new Response(wire, {
            status: 200,
          });
        }
        if (strUrl.includes("AID=0")) {
          const innerFields = decodeProcessSessionSetupBytes(options.body);
          recordedSetupTemporary.push(
            innerFields.some((f) => f.fieldNumber === 46 && f.value === 1)
          );
          return new Response("2\n[]", { status: 200 });
        }
        if (strUrl.includes("AID=2")) {
          if (forceRefuseTemp && recordedSetupTemporary[recordedSetupTemporary.length - 1] === true) {
            return new Response('["BardErrorInfo",[1050]]', { status: 200 });
          }
          return new Response("[[2,[]]]", { status: 200 });
        }
        return new Response("[]", { status: 200 });
      });

      const credentials = {
        connectionId: "acc-exec-1",
        apiKey: VALID_COOKIE,
        rawHeaders: { "x-9router-ephemeral": "1" },
        providerSpecificData: { historyCleanup: "auto" },
      };

      // A. Ephemeral healthcheck via x-9router-ephemeral: 1 -> f46=1, not saved in sessionStore,
      // and even without fallback immediately cleans unexpected cid (e.g. Neon+High edge case) via GzXR5e
      const ephRes = await executor.execute({
        model: "gemini-3.8-flash",
        body: {
          model: "gemini-3.8-flash",
          stream: false,
          thinking: { type: "enabled", budget_tokens: 16000 },
          _turnSettleMs: 0,
          _handshakeDelayMs: 0,
          _pollConnectTimeoutMs: 0,
          messages: [{ role: "user", content: "hi" }],
        },
        stream: false,
        credentials,
      });
      expect(ephRes.response.status).toBe(200);
      expect(ephRes.response.headers.get("x-9router-gemini-ephemeral")).toBe("temporary");
      expect(ephRes.response.headers.get("x-9router-gemini-thinking-level")).toBe("High");
      expect(recordedSetupTemporary[0]).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(deletedCids.some((s) => s.includes("c_exec_1"))).toBe(true);
      expect(collectTrackedConversationHandles({ mode: "all" })).toHaveLength(0);

      // B. Real multi-turn conversation (NO ephemeral header) -> Turn 1 NOT treated as auxiliary, Turn 2 runs Delta-Sync!
      const normalCreds = {
        connectionId: "acc-exec-1",
        apiKey: VALID_COOKIE,
        rawHeaders: {},
        providerSpecificData: { historyCleanup: "auto" },
      };
      const turn1Body = {
        model: "gemini-3.8-flash",
        stream: false,
        output_config: { effort: "medium" },
        _turnSettleMs: 0,
        _handshakeDelayMs: 0,
        _pollConnectTimeoutMs: 0,
        messages: [{ role: "user", content: "Help me design a TypeScript CLI parser for subcommands." }],
      };
      const t1 = await executor.execute({
        model: "gemini-3.8-flash",
        body: turn1Body,
        stream: false,
        credentials: normalCreds,
      });
      expect(t1.response.status).toBe(200);
      expect(t1.response.headers.get("x-9router-gemini-ephemeral")).toBeNull();
      expect(t1.response.headers.get("x-9router-gemini-thinking-level")).toBe("Medium");
      expect(recordedSetupTemporary[1]).toBe(false);

      const t2 = await executor.execute({
        model: "gemini-3.8-flash",
        body: {
          model: "gemini-3.8-flash",
          stream: false,
          _turnSettleMs: 0,
          _handshakeDelayMs: 0,
          _pollConnectTimeoutMs: 0,
          messages: [
            ...turn1Body.messages,
            { role: "assistant", content: "Reply 2" },
            { role: "user", content: "Now add support for --verbose flag." },
          ],
        },
        stream: false,
        credentials: normalCreds,
      });
      expect(t2.response.status).toBe(200);
      expect(t2.response.headers.get("x-9router-gemini-session-mode")).toBe("delta");
      expect(recordedSetupTemporary[2]).toBe(false);
      // Active Delta-Sync conversation c_exec_2 was NOT deleted
      expect(deletedCids.some((s) => s.includes("c_exec_2"))).toBe(false);

      // C. Auxiliary one-shot fallback when f46=1 is refused -> sets x-9router-gemini-ephemeral=cleanup & schedules GzXR5e
      forceRefuseTemp = true;
      const auxFallbackRes = await executor.execute({
        model: "gemini-3.8-flash",
        body: {
          model: "gemini-3.8-flash",
          stream: false,
          _turnSettleMs: 0,
          _handshakeDelayMs: 0,
          _pollConnectTimeoutMs: 0,
          messages: [{ role: "user", content: "Summarize this short paragraph please." }],
        },
        stream: false,
        credentials: normalCreds,
      });
      expect(auxFallbackRes.response.status).toBe(200);
      expect(auxFallbackRes.response.headers.get("x-9router-gemini-ephemeral")).toBe("cleanup");
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(deletedCids.length).toBeGreaterThanOrEqual(2);

      // D. historyCleanup: "off" skips f46=1 even on auxiliary single-turn prompts and skips cleanup RPCs
      forceRefuseTemp = false;
      const beforeOffDeletes = deletedCids.length;
      const offCreds = {
        connectionId: "acc-exec-1",
        apiKey: VALID_COOKIE,
        rawHeaders: {},
        providerSpecificData: { historyCleanup: "off" },
      };
      const offRes = await executor.execute({
        model: "gemini-3.8-flash",
        body: {
          model: "gemini-3.8-flash",
          stream: false,
          _turnSettleMs: 0,
          _handshakeDelayMs: 0,
          _pollConnectTimeoutMs: 0,
          messages: [{ role: "user", content: "ping" }],
        },
        stream: false,
        credentials: offCreds,
      });
      expect(offRes.response.status).toBe(200);
      expect(offRes.response.headers.get("x-9router-gemini-ephemeral")).toBeNull();
      expect(recordedSetupTemporary[recordedSetupTemporary.length - 1]).toBe(false);
      expect(deletedCids).toHaveLength(beforeOffDeletes);
    });
  });

  describe("7. POST /api/providers/[id]/cleanup-sessions API Route", () => {
    it("validates provider id and cleans tracked sessions via GzXR5e", async () => {
      const badReq = new Request("http://localhost/api/providers/openai/cleanup-sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "all" }),
      });
      const badRes = await cleanupSessionsPOST(badReq, { params: Promise.resolve({ id: "openai" }) });
      expect(badRes.status).toBe(400);

      vi.mocked(getProviderConnections).mockResolvedValue([
        {
          id: "conn-api-1",
          provider: "gemini-web",
          apiKey: VALID_COOKIE,
          providerSpecificData: { authUser: "1", proxyPoolId: "pool-abc" },
        },
      ]);
      const resolvedPoolProxy = { http: "http://pool-abc.local:8888" };
      vi.mocked(resolveConnectionProxyConfig).mockResolvedValue(resolvedPoolProxy);

      saveConversationState("sess-api-active", {
        connectionId: "conn-api-1",
        cid: "c_api_active_1",
        rid: "r_a1",
        rcid: "rc_a1",
        model: "gemini-3.8-flash",
        turnIndex: 3,
        isExplicitSession: true,
        authUser: "1",
      });
      enqueuePendingDelete({
        cid: "c_api_pending_1",
        connectionId: "conn-api-1",
        authUser: "1",
        reason: "stale",
      });

      const deletedCids = [];
      const seenRouteProxies = [];
      setGeminiWebFetchForTests(async (url, options = {}, proxyOpts = null) => {
        if (String(url).includes("/app")) {
          return new Response(buildAppPageHtml("api_snlm0e"), { status: 200 });
        }
        if (String(url).includes("rpcids=GzXR5e")) {
          const p = new URLSearchParams(String(options.body));
          deletedCids.push(p.get("f.req"));
          seenRouteProxies.push(proxyOpts);
          return new Response(`[[["wrb.fr","GzXR5e","[]"]]]`, { status: 200 });
        }
        return new Response("[]", { status: 200 });
      });

      // mode: "idle" leaves active explicit session untouched and cleans pending delete
      const idleReq = new Request("http://localhost/api/providers/gemini-web/cleanup-sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "idle" }),
      });
      const idleRes = await cleanupSessionsPOST(idleReq, {
        params: Promise.resolve({ id: "gemini-web" }),
      });
      const idleJson = await idleRes.json();
      expect(idleJson).toEqual({
        ok: true,
        cleanedCount: 1,
        failedCount: 0,
        remainingTracked: 1,
      });
      expect(resolveConnectionProxyConfig).toHaveBeenCalledWith({
        authUser: "1",
        proxyPoolId: "pool-abc",
      });
      expect(seenRouteProxies[0]).toEqual(resolvedPoolProxy);

      // mode: "all" cleans remaining active tracked session too
      const allReq = new Request("http://localhost/api/providers/gemini-web/cleanup-sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "all" }),
      });
      const allRes = await cleanupSessionsPOST(allReq, {
        params: Promise.resolve({ id: "gemini-web" }),
      });
      const allJson = await allRes.json();
      expect(allJson).toEqual({
        ok: true,
        cleanedCount: 1,
        failedCount: 0,
        remainingTracked: 0,
      });
      expect(deletedCids.some((s) => s.includes("c_api_pending_1"))).toBe(true);
      expect(deletedCids.some((s) => s.includes("c_api_active_1"))).toBe(true);
    });

    it("defers pending delete cleanup while an account turn is active and deletes after endTurn()", async () => {
      resetAccountStatesForTests();
      resetSessionStoreForTests();
      clearPendingDeletesForTests();

      const state = getOrCreateAccountState("conn-active-turn", VALID_COOKIE);
      state.snlm0e = "AJv_active";

      enqueuePendingDelete({
        cid: "c_defer_while_busy",
        connectionId: "conn-active-turn",
        reason: "ephemeral_fallback",
      });

      const deletedCids = [];
      setGeminiWebFetchForTests(async (url, options = {}) => {
        if (String(url).includes("rpcids=GzXR5e")) {
          const p = new URLSearchParams(String(options.body));
          deletedCids.push(p.get("f.req"));
          return new Response(`[[["wrb.fr","GzXR5e","[]"]]]`, { status: 200 });
        }
        return new Response("[]", { status: 200 });
      });

      const endTurn = beginAccountTurn(state);
      const deferredPass = await runCleanupPass({ limit: 5, interCallDelayMs: 0 });
      expect(deferredPass).toMatchObject({
        skipped: false,
        attempted: 0,
        deleted: 0,
        failed: 0,
        deferred: 1,
      });
      expect(deletedCids).toHaveLength(0);
      expect(peekPendingDeletes().map((x) => x.cid)).toEqual(["c_defer_while_busy"]);

      endTurn();
      const resumedPass = await runCleanupPass({ limit: 5, interCallDelayMs: 0 });
      expect(resumedPass).toMatchObject({
        skipped: false,
        attempted: 1,
        deleted: 1,
        failed: 0,
        deferred: 0,
      });
      expect(deletedCids).toHaveLength(1);
      expect(deletedCids[0]).toContain("c_defer_while_busy");
      expect(peekPendingDeletes()).toHaveLength(0);
    });
  });
});
