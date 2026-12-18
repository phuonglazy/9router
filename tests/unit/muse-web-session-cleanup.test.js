import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  claimMusePendingDeletes,
  clearMuseConversationState,
  completeMusePendingDelete,
  configureMuseSessionStorePersistenceForTests,
  enqueueMusePendingDelete,
  extractMuseThreadId,
  failMusePendingDelete,
  flushMuseSessionStoreToDisk,
  getMuseConversationState,
  getMusePendingDeletes,
  getMuseSlotTtlMs,
  ONE_SHOT_IDLE_TTL_MS,
  pruneExpiredMuseSessions,
  releaseMusePendingDelete,
  resetMuseSessionStoreForTests,
  saveMuseConversationState,
  SESSION_TTL_MS,
} from "open-sse/executors/muse-web/sessionStore.js";
import {
  MuseWebExecutor,
  resetMuseCleanupRegistryForTests,
  resolveMuseCleanupConnection,
} from "open-sse/executors/muse-web.js";
import {
  acquireAccountLease,
  resetMuseTabPoolForTests,
  resolveMuseAccountKey,
} from "open-sse/executors/muse-web/tabPool.js";
import {
  runMuseCleanupPass,
  deleteMuseThreadNow,
  ensureMuseCleanupSweeperStarted,
  resolveMuseHistoryCleanupSetting,
  stopMuseCleanupSweeper,
} from "open-sse/executors/muse-web/sessionCleanup.js";
import {
  deleteMuseSession,
  listMuseSessions,
  MUSE_GATEWAY_DEFAULTS,
} from "open-sse/executors/muse-web/gatewayClient.js";

const THREAD_A = "11111111-2222-4333-8444-555555555555";
const THREAD_B = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const THREAD_C = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";

const threadUrl = (id) => `https://muse.ai/thread/${id}`;

let tmpDir;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-cleanup-"));
  resetMuseSessionStoreForTests();
  configureMuseSessionStorePersistenceForTests(path.join(tmpDir, "sessions.json"));
});

afterEach(async () => {
  stopMuseCleanupSweeper();
  resetMuseCleanupRegistryForTests();
  await resetMuseTabPoolForTests();
  resetMuseSessionStoreForTests();
  configureMuseSessionStorePersistenceForTests(undefined);
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore cleanup failures */
  }
});

describe("extractMuseThreadId", () => {
  it("parses a canonical thread URL", () => {
    expect(extractMuseThreadId(threadUrl(THREAD_A))).toBe(THREAD_A);
  });

  it("accepts a trailing slash, query or hash", () => {
    expect(extractMuseThreadId(`${threadUrl(THREAD_A)}/`)).toBe(THREAD_A);
    expect(extractMuseThreadId(`${threadUrl(THREAD_A)}?x=1`)).toBe(THREAD_A);
    expect(extractMuseThreadId(`${threadUrl(THREAD_A)}#top`)).toBe(THREAD_A);
  });

  it("rejects non-thread and malformed URLs", () => {
    expect(extractMuseThreadId("https://muse.ai/thread/new")).toBeNull();
    expect(extractMuseThreadId("https://muse.ai/chat/abc")).toBeNull();
    expect(extractMuseThreadId("not-a-url")).toBeNull();
    expect(extractMuseThreadId(null)).toBeNull();
  });
});

describe("getMuseSlotTtlMs", () => {
  it("gives one-shot turns a short TTL and explicit sessions the full TTL", () => {
    expect(getMuseSlotTtlMs({ turnIndex: 1, isExplicitSession: false })).toBe(ONE_SHOT_IDLE_TTL_MS);
    expect(getMuseSlotTtlMs({ turnIndex: 1, isExplicitSession: true })).toBe(SESSION_TTL_MS);
    expect(getMuseSlotTtlMs({ turnIndex: 3, isExplicitSession: false })).toBe(SESSION_TTL_MS);
    expect(getMuseSlotTtlMs(null)).toBe(SESSION_TTL_MS);
  });
});

describe("pending delete queue", () => {
  it("rejects ids that are not muse thread UUIDs", () => {
    expect(enqueueMusePendingDelete({ sessionId: "nope" })).toBeNull();
    expect(enqueueMusePendingDelete({ sessionId: "" })).toBeNull();
    expect(getMusePendingDeletes()).toHaveLength(0);
  });

  it("deduplicates and claims each entry once", () => {
    enqueueMusePendingDelete({ sessionId: THREAD_A, reason: "first" });
    enqueueMusePendingDelete({ sessionId: THREAD_A, reason: "second" });
    enqueueMusePendingDelete({ sessionId: THREAD_B });

    const pending = getMusePendingDeletes();
    expect(pending).toHaveLength(2);
    expect(pending.find((i) => i.sessionId === THREAD_A).reason).toBe("first");

    const firstClaim = claimMusePendingDeletes(5);
    expect(firstClaim.map((i) => i.sessionId).sort()).toEqual([THREAD_A, THREAD_B].sort());
    // In-flight entries are not claimed twice.
    expect(claimMusePendingDeletes(5)).toHaveLength(0);
  });

  it("completes a delete and drops it from the queue", () => {
    enqueueMusePendingDelete({ sessionId: THREAD_A });
    claimMusePendingDeletes(5);
    expect(completeMusePendingDelete(THREAD_A)).toBe(true);
    expect(getMusePendingDeletes()).toHaveLength(0);
  });

  it("retries until maxAttempts then gives up", () => {
    enqueueMusePendingDelete({ sessionId: THREAD_A });
    expect(failMusePendingDelete(THREAD_A, { maxAttempts: 3 })).toBe(true);
    expect(failMusePendingDelete(THREAD_A, { maxAttempts: 3 })).toBe(true);
    expect(failMusePendingDelete(THREAD_A, { maxAttempts: 3 })).toBe(false);
    expect(getMusePendingDeletes()).toHaveLength(0);
  });

  it("drops the entry immediately on a permanent failure", () => {
    enqueueMusePendingDelete({ sessionId: THREAD_A });
    expect(failMusePendingDelete(THREAD_A, { maxAttempts: 3, permanent: true })).toBe(false);
    expect(getMusePendingDeletes()).toHaveLength(0);
  });

  it("persists and reloads the queue across restarts", () => {
    enqueueMusePendingDelete({ sessionId: THREAD_A, reason: "expired" });
    flushMuseSessionStoreToDisk();

    resetMuseSessionStoreForTests();
    configureMuseSessionStorePersistenceForTests(path.join(tmpDir, "sessions.json"));

    const reloaded = getMusePendingDeletes();
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]).toMatchObject({ sessionId: THREAD_A, reason: "expired" });
  });
});

describe("slot bookkeeping enqueues cleanup", () => {
  it("queues the old thread when a slot is superseded by a new one", () => {
    saveMuseConversationState("ses_one", {
      connectionId: "conn-1",
      threadUrl: threadUrl(THREAD_A),
      turnIndex: 1,
    });
    expect(getMusePendingDeletes()).toHaveLength(0);

    saveMuseConversationState("ses_one", {
      connectionId: "conn-1",
      threadUrl: threadUrl(THREAD_B),
      turnIndex: 2,
    });

    const pending = getMusePendingDeletes();
    expect(pending.map((i) => i.sessionId)).toEqual([THREAD_A]);
    expect(pending[0].reason).toBe("superseded");
  });

  it("does not queue a thread while another slot still points at it", () => {
    saveMuseConversationState("ses_one", {
      connectionId: "conn-1",
      threadUrl: threadUrl(THREAD_A),
    });
    saveMuseConversationState("ses_two", {
      connectionId: "conn-1",
      threadUrl: threadUrl(THREAD_A),
    });

    // Replacing one of the two slots must not delete the shared thread.
    saveMuseConversationState("ses_one", {
      connectionId: "conn-1",
      threadUrl: threadUrl(THREAD_B),
    });

    expect(getMusePendingDeletes()).toHaveLength(0);
  });

  it("queues the thread when its slot is cleared", () => {
    saveMuseConversationState("ses_one", {
      connectionId: "conn-1",
      threadUrl: threadUrl(THREAD_C),
    });
    clearMuseConversationState("ses_one");
    expect(getMusePendingDeletes().map((i) => i.sessionId)).toEqual([THREAD_C]);
  });

  it("expires one-shot slots early and queues their threads", () => {
    const now = Date.now();
    saveMuseConversationState("ses_oneshot", {
      connectionId: "conn-1",
      threadUrl: threadUrl(THREAD_A),
      turnIndex: 1,
      isExplicitSession: false,
    });

    // Drive expiry by pruning with a synthetic "now".
    pruneExpiredMuseSessions(now + ONE_SHOT_IDLE_TTL_MS + 1000);

    expect(getMuseConversationState("ses_oneshot", "conn-1")).toBeNull();
    expect(getMusePendingDeletes().map((i) => i.sessionId)).toEqual([THREAD_A]);
  });

  it("keeps explicit multi-turn sessions beyond the one-shot TTL", () => {
    const now = Date.now();
    saveMuseConversationState("ses_long", {
      connectionId: "conn-1",
      threadUrl: threadUrl(THREAD_B),
      turnIndex: 1,
      isExplicitSession: true,
    });

    pruneExpiredMuseSessions(now + ONE_SHOT_IDLE_TTL_MS + 1000);

    expect(getMuseConversationState("ses_long", "conn-1")?.threadUrl).toBe(threadUrl(THREAD_B));
    expect(getMusePendingDeletes()).toHaveLength(0);
  });
});

describe("gateway client helpers", () => {
  const fakeConnection = (handler) => ({
    requestJson: vi.fn(async (verb, p, body) => {
      const { status, text } = await handler(verb, p, body);
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { status, ok: status >= 200 && status < 300, text, json };
    }),
    request: vi.fn(async (verb, p, body) => {
      const { status, text } = await handler(verb, p, body);
      return { status, body: Buffer.from(text, "utf8") };
    }),
  });

  it("lists sessions from result.sessions", async () => {
    const connection = fakeConnection(async () => ({
      status: 200,
      text: JSON.stringify({ ok: true, result: { sessions: [{ session_id: THREAD_A }] } }),
    }));
    await expect(listMuseSessions(connection)).resolves.toEqual([{ session_id: THREAD_A }]);
  });

  it("throws when the list call fails", async () => {
    const connection = fakeConnection(async () => ({ status: 401, text: "nope" }));
    await expect(listMuseSessions(connection)).rejects.toThrow(/session list failed/);
  });

  it("sends method + session_id when deleting", async () => {
    const connection = fakeConnection(async () => ({
      status: 200,
      text: JSON.stringify({ ok: true }),
    }));
    const result = await deleteMuseSession(connection, THREAD_A);
    expect(result.ok).toBe(true);
    expect(connection.requestJson).toHaveBeenCalledWith("POST", "/api/session/delete", {
      method: "/api/session/delete",
      session_id: THREAD_A,
    });
  });

  it("treats 404 as already gone", async () => {
    const connection = fakeConnection(async () => ({ status: 404, text: "{}" }));
    await expect(deleteMuseSession(connection, THREAD_A)).resolves.toMatchObject({
      ok: true,
      alreadyGone: true,
    });
  });

  it("marks 401/403 as permanent failures", async () => {
    for (const status of [401, 403]) {
      const connection = fakeConnection(async () => ({ status, text: "{}" }));
      await expect(deleteMuseSession(connection, THREAD_A)).resolves.toMatchObject({
        ok: false,
        permanent: true,
      });
    }
  });

  it("rejects empty ids without calling the gateway", async () => {
    const connection = fakeConnection(async () => ({ status: 200, text: "{}" }));
    await expect(deleteMuseSession(connection, "  ")).resolves.toMatchObject({ ok: false });
    expect(connection.requestJson).not.toHaveBeenCalled();
  });

  it("exposes the daemon service constant", () => {
    expect(MUSE_GATEWAY_DEFAULTS.service).toBe(0);
    expect(MUSE_GATEWAY_DEFAULTS.protocol).toBe("Noise_XX_25519_AESGCM_SHA256");
  });
});

describe("runMuseCleanupPass", () => {
  const makeGateway = (sessions = []) => ({
    requestJson: vi.fn(async (verb, p, body) => {
      if (p === "/api/session/list") {
        return {
          status: 200,
          ok: true,
          text: JSON.stringify({ ok: true, result: { sessions } }),
          json: { ok: true, result: { sessions } },
        };
      }
      const exists = sessions.some((s) => s.session_id === body?.session_id) || true;
      return {
        status: exists ? 200 : 404,
        ok: true,
        text: JSON.stringify({ ok: true }),
        json: { ok: true },
      };
    }),
    close: vi.fn(),
  });

  it("skips everything when historyCleanup is off", async () => {
    enqueueMusePendingDelete({ sessionId: THREAD_A });
    const gateway = makeGateway();
    const result = await runMuseCleanupPass({ gateway, historyCleanupMode: "off" });
    expect(result).toMatchObject({ skipped: true, reason: "history_cleanup_off" });
    expect(gateway.requestJson).not.toHaveBeenCalled();
    // Entry stays queued for when cleanup is re-enabled.
    expect(getMusePendingDeletes()).toHaveLength(1);
  });

  it("deletes queued threads and drains the queue", async () => {
    enqueueMusePendingDelete({ sessionId: THREAD_A });
    enqueueMusePendingDelete({ sessionId: THREAD_B });
    const gateway = makeGateway();
    const result = await runMuseCleanupPass({
      gateway,
      interCallDelayMs: 0,
      historyCleanupMode: "auto",
    });
    expect(result).toMatchObject({ skipped: false, attempted: 2, deleted: 2, failed: 0 });
    expect(getMusePendingDeletes()).toHaveLength(0);
  });

  it("never deletes a thread the account flags as primary", async () => {
    enqueueMusePendingDelete({ sessionId: THREAD_A });
    const gateway = makeGateway([{ session_id: THREAD_A, is_primary: true }]);
    const result = await runMuseCleanupPass({
      gateway,
      interCallDelayMs: 0,
      historyCleanupMode: "auto",
    });

    const deleteCalls = gateway.requestJson.mock.calls.filter(
      ([, p]) => p === "/api/session/delete"
    );
    expect(deleteCalls).toHaveLength(0);
    expect(result.deleted).toBe(0);
    expect(getMusePendingDeletes()).toHaveLength(0);
  });

  it("counts permanent failures and drops the entry", async () => {
    enqueueMusePendingDelete({ sessionId: THREAD_A });
    const gateway = {
      requestJson: vi.fn(async (verb, p) => {
        if (p === "/api/session/list") {
          return { status: 200, text: JSON.stringify({ ok: true, result: { sessions: [] } }) };
        }
        return { status: 403, text: JSON.stringify({ ok: false }) };
      }),
      close: vi.fn(),
    };
    const result = await runMuseCleanupPass({
      gateway,
      interCallDelayMs: 0,
      historyCleanupMode: "auto",
    });
    expect(result.failed).toBe(1);
    expect(getMusePendingDeletes()).toHaveLength(0);
  });

  it("returns early when the queue is empty", async () => {
    const gateway = makeGateway();
    const result = await runMuseCleanupPass({ gateway, historyCleanupMode: "auto" });
    expect(result).toMatchObject({ skipped: false, attempted: 0 });
    expect(gateway.requestJson).not.toHaveBeenCalled();
  });
});

describe("deleteMuseThreadNow", () => {
  it("returns a skip result when no id is given", async () => {
    await expect(deleteMuseThreadNow({ sessionId: "" })).resolves.toMatchObject({
      ok: false,
      skipped: true,
    });
  });

  it("reports gateway unavailability without throwing", async () => {
    const result = await deleteMuseThreadNow({
      sessionId: THREAD_A,
      resolveConnection: async () => ({ missing: true }),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/gateway|missing/);
  });

  it("deletes through a resolver-provided gateway", async () => {
    const gateway = { requestJson: vi.fn(async () => ({ status: 200, text: "{}" })) };
    const result = await deleteMuseThreadNow({
      sessionId: THREAD_A,
      resolveConnection: async () => ({ gateway }),
    });
    expect(result.ok).toBe(true);
    expect(gateway.requestJson).toHaveBeenCalledWith("POST", "/api/session/delete", {
      method: "/api/session/delete",
      session_id: THREAD_A,
    });
  });
});

describe("resolveMuseHistoryCleanupSetting", () => {
  it("honours an explicit override", async () => {
    await expect(resolveMuseHistoryCleanupSetting("off")).resolves.toBe("off");
    await expect(resolveMuseHistoryCleanupSetting("TEMPORARY")).resolves.toBe("temporary");
  });

  it("falls back to auto for unknown values", async () => {
    await expect(resolveMuseHistoryCleanupSetting("bogus")).resolves.toBe("auto");
    await expect(resolveMuseHistoryCleanupSetting(null)).resolves.toBe("auto");
  });
});

describe("ensureMuseCleanupSweeperStarted", () => {
  it("does not start a timer under vitest", () => {
    expect(ensureMuseCleanupSweeperStarted()).toBe(false);
  });

  it("defers queued deletes without consuming attempts when resolveConnection returns { defer: true }", async () => {
    enqueueMusePendingDelete({ sessionId: THREAD_A, connectionId: "conn-defer" });
    enqueueMusePendingDelete({ sessionId: THREAD_B, connectionId: "conn-ready" });

    const deletedIds = [];
    const mockGateway = {
      requestJson: vi.fn(async (_verb, p, body) => {
        if (p === "/api/session/list") {
          return { status: 200, text: JSON.stringify({ ok: true, result: { sessions: [] } }) };
        }
        if (p === "/api/session/delete") {
          deletedIds.push(body?.session_id);
        }
        return { status: 200, text: JSON.stringify({ ok: true }) };
      }),
      close: vi.fn(),
    };

    const resolveConnection = vi.fn(async (connId) => {
      if (connId === "conn-defer") return { defer: true };
      return { gateway: mockGateway };
    });

    const pass1 = await runMuseCleanupPass({
      resolveConnection,
      interCallDelayMs: 0,
      historyCleanupMode: "auto",
    });
    expect(pass1).toMatchObject({ skipped: false, attempted: 1, deleted: 1, failed: 0, deferred: 1 });
    expect(deletedIds).toEqual([THREAD_B]);

    // THREAD_A stays queued with attempts = 0 and was released from inFlightDeletes.
    const remaining = getMusePendingDeletes();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ sessionId: THREAD_A, attempts: 0 });

    // Second pass (after manual release check too) deletes THREAD_A once un-deferred.
    expect(releaseMusePendingDelete(THREAD_A)).toBe(false);
    const pass2 = await runMuseCleanupPass({
      resolveConnection: async () => ({ gateway: mockGateway }),
      interCallDelayMs: 0,
      historyCleanupMode: "auto",
    });
    expect(pass2).toMatchObject({ skipped: false, attempted: 1, deleted: 1, failed: 0, deferred: 0 });
    expect(getMusePendingDeletes()).toHaveLength(0);
  });

  it("maintains per-connection cleanup registry across accounts and defers when busy", async () => {
    const credsA = {
      connectionId: "conn-multi-a",
      apiKey: "hatch_sess=sess_alpha; hatch_native_auth_device=dev_alpha",
    };
    const credsB = {
      connectionId: "conn-multi-b",
      apiKey: "hatch_sess=sess_beta; hatch_native_auth_device=dev_beta",
    };
    const keyA = resolveMuseAccountKey(credsA.connectionId, credsA.apiKey);

    const executor = new MuseWebExecutor();
    for (const creds of [credsA, credsB]) {
      await executor
        .execute({
          model: "muse-chat",
          body: { messages: [{ role: "user", content: "hi" }] },
          stream: false,
          credentials: creds,
          signal: AbortSignal.abort(),
        })
        .catch(() => {});
    }

    const releaseA = await acquireAccountLease(keyA);
    try {
      await expect(
        resolveMuseCleanupConnection("conn-multi-a", { sessionId: THREAD_A })
      ).resolves.toMatchObject({ defer: true });

      const resolvedB = await resolveMuseCleanupConnection("conn-multi-b", { sessionId: THREAD_B });
      expect(resolvedB.defer).toBeFalsy();
      expect(resolvedB.cookieHeader).toContain("sess_beta");
    } finally {
      releaseA();
    }

    const resolvedAIdle = await resolveMuseCleanupConnection("conn-multi-a", {
      sessionId: THREAD_A,
    });
    expect(resolvedAIdle.defer).toBeFalsy();
    expect(resolvedAIdle.cookieHeader).toContain("sess_alpha");

    await expect(
      resolveMuseCleanupConnection("conn-unregistered", { sessionId: THREAD_A })
    ).resolves.toMatchObject({ missing: true });
  });
});
