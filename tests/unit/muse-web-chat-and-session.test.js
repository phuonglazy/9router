import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockAcquireBrowserContext, mockReleaseBrowserContext, mockUpdateProviderConnection } =
  vi.hoisted(() => ({
    mockAcquireBrowserContext: vi.fn(),
    mockReleaseBrowserContext: vi.fn(),
    mockUpdateProviderConnection: vi.fn(async () => ({})),
  }));

vi.mock("open-sse/services/browserPool.js", () => ({
  acquireBrowserContext: mockAcquireBrowserContext,
  releaseBrowserContext: mockReleaseBrowserContext,
}));

vi.mock("open-sse/executors/browserExecutableCheck.js", () => ({
  isMissingBrowserExecutable: (msg) => /browser.*binary|executable/i.test(String(msg || "")),
  resolveSystemChromeExecutable: () => null,
}));

vi.mock("@/lib/localDb", () => ({
  updateProviderConnection: mockUpdateProviderConnection,
}));

import museWebRegistry from "open-sse/providers/registry/muse-web.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { WEB_LOGIN_CONFIGS } from "open-sse/services/webLoginConfig.js";
import { fetchWebIdentity } from "open-sse/services/webIdentity.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import {
  extractMuseSessHash,
  isMuseThreadUrl,
  MuseWebAuthError,
  renewSession,
  toMuseCookies,
} from "open-sse/executors/muse-web/session.js";
import * as dom from "open-sse/executors/muse-web/dom.js";
import { parseQuotaData } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";
import {
  configureMuseSessionStorePersistenceForTests,
  flushMuseSessionStoreToDisk,
  getMuseConversationState,
  getPinnedMuseConnectionId,
  resetMuseSessionStoreForTests,
  saveMuseConversationState,
} from "open-sse/executors/muse-web/sessionStore.js";
import {
  acquireAccountLease,
  COMPOSER_IDLE_TIMEOUT_MS,
  isAccountBusy,
  MuseWebLeaseTimeoutError,
  resetMuseTabPoolForTests,
  resolveMuseAccountKey,
} from "open-sse/executors/muse-web/tabPool.js";
import { MuseWebExecutor } from "open-sse/executors/muse-web.js";
import {
  getMuseWebUsage,
  resetMuseWebUsageCacheForTests,
} from "open-sse/services/usage/muse-web.js";

function createMockMuseBrowserHarness({
  replyQueue = [],
  threadIdPrefix = "thread_demo",
  redirectSavedThreadToNew = false,
  quotaDialogText = "Pro plan\n35% used\nWeekly limit resets on Monday\nAdditional tokens 10% used (900 left)",
  quotaMenuSequence = null,
  requireMenuSuccessForDialog = false,
  enableMouseClick = false,
  flightPayloadText = null,
  // Real Muse SPA reuses ONE assistant bubble node across turns: `agentCount` and
  // `replyKeys` stay flat while only `userKey` / reply version / text advance.
  reuseAgentBubble = false,
  // Number of composer probes that still report "generating" (Stop button shown)
  // before the tab settles, mimicking a warm tab that is still finishing turn N-1.
  composerGeneratingPolls = 0,
  // Leftover draft text a reused composer may still hold.
  leftoverDraft = "",
  // Report an empty reply stream (forces the "no first token" timeout path).
  suppressReplies = false,
  // Number of leading COMPOSER_STATE probes that throw (SPA mid-navigation).
  composerStateThrows = 0,
  // Called right after a successful send, e.g. to abort the client mid-turn.
  onSend = null,
  contextCookies = [
    { name: "hatch_sess", value: "sess_tok_alpha" },
    { name: "hatch_native_auth_device", value: "dev_tok_alpha" },
    { name: "hatch_gw", value: "gw_rotated_ctx" },
  ],
} = {}) {
  let threadCounter = 1;
  let quotaMenuCallCount = 0;
  let menuSucceeded = !requireMenuSuccessForDialog;
  const pages = [];
  const gotoUrls = [];
  const sentPrompts = [];
  const attachedFiles = [];
  const pressedKeys = [];
  const mouseClicks = [];
  const composerProbeLog = [];

  const createPage = () => {
    let closed = false;
    let currentUrl = "about:blank";
    let currentInput = "";
    let lastSubmittedPrompt = "";
    let composerProbes = 0;
    let draftInjected = false;
    const replies = [];
    const responseListeners = new Set();

    const page = {
      isClosed: () => closed,
      url: () => currentUrl,
      on: (evt, fn) => {
        if (evt === "response") responseListeners.add(fn);
      },
      off: (evt, fn) => {
        if (evt === "response") responseListeners.delete(fn);
      },
      emitResponse: (url, status, bodyText = "") => {
        for (const fn of responseListeners) {
          fn({
            url: () => url,
            status: () => status,
            text: async () => bodyText,
          });
        }
      },
      ...(enableMouseClick
        ? {
            mouse: {
              click: async (x, y) => {
                mouseClicks.push({ x, y });
                if (flightPayloadText && mouseClicks.length === 2) {
                  page.emitResponse("https://muse.ai/thread/new?_rsc=1", 200, flightPayloadText);
                }
              },
            },
          }
        : {}),
      context: () => context,
      keyboard: {
        press: async (key) => {
          pressedKeys.push(key);
        },
      },
      goto: async (url) => {
        gotoUrls.push(url);
        if (redirectSavedThreadToNew && url.startsWith("https://muse.ai/thread/") && !url.endsWith("/new")) {
          currentUrl = "https://muse.ai/thread/new";
        } else {
          currentUrl = url;
        }
      },
      close: async () => {
        closed = true;
      },
      evaluate: async (script) => {
        const src = String(script || "");

        if (src === dom.PAGE_STATE) {
          const parsed = currentUrl.startsWith("http")
            ? new URL(currentUrl)
            : { pathname: "/", href: currentUrl };
          return {
            ready: true,
            hasInput: true,
            path: parsed.pathname,
            href: currentUrl,
            head: "",
          };
        }

        if (src.includes("Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')")) {
          const m = /setter\.call\(ta,\s*("(?:\\.|[^"\\])*")\)/.exec(src);
          currentInput = m ? JSON.parse(m[1]) : "";
          if (currentInput) sentPrompts.push(currentInput);
          return { ok: true, len: currentInput.length };
        }

        if (src === dom.CLICK_SEND) {
          lastSubmittedPrompt = currentInput;
          currentInput = "";
          if (suppressReplies) return "clicked";
          const nextReply = replyQueue.length > 0 ? replyQueue.shift() : "Default Muse reply";
          const resolvedReply =
            typeof nextReply === "function" ? nextReply(lastSubmittedPrompt) : String(nextReply);
          replies.push(resolvedReply);
          if (currentUrl === "https://muse.ai/thread/new") {
            currentUrl = `https://muse.ai/thread/${threadIdPrefix}_${threadCounter++}`;
          }
          onSend?.({ page, sentPrompt: lastSubmittedPrompt, turn: replies.length });
          return "clicked";
        }

        if (src === dom.INPUT_EMPTY) {
          return currentInput === "";
        }

        if (src === dom.COMPOSER_STATE || src.startsWith("(() => {\n  const ta = document.querySelector(\"textarea\");")) {
          composerProbes += 1;
          const threw = composerProbes <= composerStateThrows;
          composerProbeLog.push({ pageIndex: pages.length, probe: composerProbes, threw });
          if (threw) {
            // Transient failure while the SPA swaps routes (detached document).
            throw new Error("Execution context was destroyed, most likely because of a navigation");
          }
          const generating = composerProbes <= composerGeneratingPolls;
          if (!draftInjected && leftoverDraft) {
            draftInjected = true;
            currentInput = leftoverDraft;
          }
          return {
            hasInput: true,
            value: currentInput,
            generating,
            path: currentUrl,
            href: currentUrl,
            expectedPath: "",
          };
        }

        if (src.includes("new DataTransfer()")) {
          const fileMatch = /new File\(\[bytes\],\s*("(?:\\.|[^"\\])*"),\s*\{\s*type:\s*("(?:\\.|[^"\\])*")/.exec(
            src
          );
          attachedFiles.push({
            filename: fileMatch ? JSON.parse(fileMatch[1]) : "unknown",
            mime: fileMatch ? JSON.parse(fileMatch[2]) : "application/octet-stream",
          });
          return { ok: true };
        }

        if (src === dom.QUOTA_SETTINGS_ENTRY || src === dom.quotaSettingsEntryScript(true)) {
          return { ok: true, target: '[data-testid="hatch-dock-more"]', x: 42, y: 740 };
        }
        if (src === dom.QUOTA_MENU_ITEM || src === dom.quotaMenuItemScript(true)) {
          quotaMenuCallCount += 1;
          if (Array.isArray(quotaMenuSequence) && quotaMenuSequence.length > 0) {
            const nextMenuRes = quotaMenuSequence.shift();
            if (nextMenuRes?.ok) menuSucceeded = true;
            return nextMenuRes?.ok
              ? { x: 118, y: 682, ...nextMenuRes }
              : nextMenuRes;
          }
          menuSucceeded = true;
          return enableMouseClick
            ? { ok: true, clicked: "Settings", x: 118, y: 682 }
            : { ok: true, alreadyOpen: true };
        }
        if (src === dom.QUOTA_DIALOG_TEXT) {
          if (!menuSucceeded) return { ok: false, text: "" };
          return { ok: Boolean(quotaDialogText), text: quotaDialogText };
        }

        if (src.includes("window.__9rMuseNodeIds")) {
          const reqMatch = /const reqId = ("(?:\\.|[^"\\])*");/.exec(src);
          const reqId = reqMatch ? JSON.parse(reqMatch[1]) : "";
          const lastReply = replies.length > 0 ? replies[replies.length - 1] : "";
          const userMatched = Boolean(reqId && lastSubmittedPrompt.includes(reqId));
          // reuseAgentBubble: SPA re-renders the same assistant node, so the count
          // stays 1, keys stay identical, and only text/version/userKey advance.
          const bubbleCount = reuseAgentBubble ? (replies.length > 0 ? 1 : 0) : replies.length;
          return {
            agentCount: bubbleCount,
            userCount: replies.length,
            lastText: lastReply,
            userKey: replies.length > 0 ? `u${replies.length}` : "",
            replyAfterUser: replies.length > 0,
            replyKeys: reuseAgentBubble
              ? bubbleCount > 0
                ? ["attr:msg_1"]
                : []
              : replies.map((_, idx) => `attr:msg_${idx + 1}`),
            replyVersions: reuseAgentBubble
              ? bubbleCount > 0
                ? [`attr:msg_1:h:${lastReply.length}`]
                : []
              : replies.map((r, idx) => `attr:msg_${idx + 1}:h:${r.length}`),
            localUserFound: userMatched,
            localReplyBound: Boolean(userMatched && lastReply),
            localReplyText: userMatched ? lastReply : "",
            localReplyKey: userMatched ? `attr:msg_${replies.length}` : "",
            localReplyVersion: userMatched ? `attr:msg_${replies.length}:h:${lastReply.length}` : "",
            rateLimited: false,
            rateLimitText: "",
            error: "",
            errorKey: "",
            connecting: false,
            generating: false,
            approval: false,
            attachments: [],
            tail: "",
          };
        }

        return {};
      },
    };

    pages.push(page);
    return page;
  };

  const context = {
    addCookies: vi.fn(async () => {}),
    cookies: vi.fn(async () => contextCookies),
    newPage: vi.fn(async () => createPage()),
    close: vi.fn(async () => {}),
  };

  mockAcquireBrowserContext.mockResolvedValue({
    id: "headless:muse-web:test",
    context,
  });

  return {
    context,
    pages,
    gotoUrls,
    sentPrompts,
    attachedFiles,
    pressedKeys,
    mouseClicks,
    composerProbeLog,
    getQuotaMenuCallCount: () => quotaMenuCallCount,
  };
}

describe("Muse Web Full Integration (Chat, Tools, Multimodal, Delta-Sync, Quota & Login)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    configureMuseSessionStorePersistenceForTests(null);
    resetMuseSessionStoreForTests();
    await resetMuseTabPoolForTests();
    resetMuseWebUsageCacheForTests();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ status: "assigned", vm_id: "vm_default", vm_state: "RUNNING" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
    );
  });

  afterEach(async () => {
    configureMuseSessionStorePersistenceForTests(undefined);
    resetMuseSessionStoreForTests();
    await resetMuseTabPoolForTests();
    resetMuseWebUsageCacheForTests();
    vi.unstubAllGlobals();
  });

  describe("1. Registry, Capabilities, Web Login Config & Identity", () => {
    it("exposes muse-web on LLM, Image, and Video pages with cookie usage enabled", () => {
      expect(museWebRegistry.serviceKinds).toEqual(["llm", "image", "video"]);
      expect(museWebRegistry.features).toMatchObject({ usage: true, usageCookie: true });
      expect(museWebRegistry.authHint).toContain("hatch_sess");
      expect(museWebRegistry.authHint).toContain("hatch_native_auth_device");

      const chatCaps = getCapabilitiesForModel("muse-web", "muse-chat");
      expect(chatCaps).toMatchObject({
        vision: true,
        pdf: true,
        tools: true,
        search: true,
        contextWindow: 200000,
        maxOutput: 64000,
      });

      const aliasCaps = getCapabilitiesForModel("mu", "muse-chat");
      expect(aliasCaps).toMatchObject({
        vision: true,
        pdf: true,
        tools: true,
        search: true,
      });
    });

    it("requires both hatch_sess and hatch_native_auth_device in WEB_LOGIN_CONFIGS and verifies status === 'assigned' via pageCheck", async () => {
      const cfg = WEB_LOGIN_CONFIGS["muse-web"];
      expect(cfg.cookieUrls).toEqual(["https://muse.ai/", "https://muse.ai/thread/new"]);
      const requiredNames = cfg.tokenSources.filter((s) => !s.optional).map((s) => s.name);
      expect(requiredNames).toEqual(["hatch_sess", "hatch_native_auth_device"]);

      const unauthCtx = {
        pages: () => [
          {
            url: () => "https://muse.ai/",
            evaluate: async () => false,
          },
        ],
      };
      expect(await cfg.pageCheck(unauthCtx)).toBe(false);

      const assignedCtx = {
        pages: () => [
          {
            url: () => "https://muse.ai/thread/new",
            evaluate: async () => true,
          },
        ],
      };
      expect(await cfg.pageCheck(assignedCtx)).toBe(true);
    });

    it("extracts stable hatch_sess hash without exposing raw cookies and validates Muse thread URLs", async () => {
      const rawA = "hatch_sess=secret_cookie_value_1; hatch_gw=gw1";
      const jsonA = JSON.stringify([
        { name: "hatch_sess", value: "secret_cookie_value_1" },
        { name: "hatch_gw", value: "gw_rotated" },
      ]);
      const rawB = "hatch_sess=secret_cookie_value_2; hatch_gw=gw1";

      const hashA1 = extractMuseSessHash(rawA);
      const hashA2 = extractMuseSessHash(jsonA);
      const hashB = extractMuseSessHash(rawB);

      expect(hashA1).toHaveLength(16);
      expect(hashA1).toBe(hashA2);
      expect(hashA1).not.toBe(hashB);
      expect(hashA1).not.toContain("secret_cookie_value");

      expect(isMuseThreadUrl("https://muse.ai/thread/abc_123")).toBe(true);
      expect(isMuseThreadUrl("https://muse.ai/thread/new")).toBe(false);
      expect(isMuseThreadUrl("https://muse.ai/thread")).toBe(false);
      expect(isMuseThreadUrl("https://example.com/thread/abc_123")).toBe(false);

      // Identity probe checks status !== "assigned" and extracts email when present
      fetch.mockResolvedValueOnce(
        Response.json({ status: "assigned", user: { email: "user@muse.example" } })
      );
      const okIdentity = await fetchWebIdentity("muse-web", rawA);
      expect(okIdentity).toMatchObject({ ok: true, status: "valid", email: "user@muse.example" });

      fetch.mockResolvedValueOnce(Response.json({ status: "unauthenticated" }));
      const badIdentity = await fetchWebIdentity("muse-web", rawA);
      expect(badIdentity.status).toBe("invalid");

      // sessionManager & upstreamHeaders support muse-web
      const sid = resolveSessionIdentity({
        headers: { "x-client-request-id": "per-turn-random-uuid" },
        body: { messages: [{ role: "user", content: "hi" }] },
        connectionId: "conn-mu-1",
        scope: "muse-web",
      });
      expect(sid.source).not.toBe("client");

      const forwarded = upstreamResponseHeaders(
        new Headers({
          "x-9router-muse-session-mode": "delta",
          "x-9router-muse-thread-id": "t_123",
          "x-unrelated": "ignored",
        })
      );
      expect(forwarded).toEqual({
        "x-9router-muse-session-mode": "delta",
        "x-9router-muse-thread-id": "t_123",
      });
    });
  });

  describe("2. Session Renewal, VM Wake Polling & Cookie Rotation (session.js)", () => {
    it("merges Set-Cookie, wakes stopped VM, polls until RUNNING, and calls onCookieRotated", async () => {
      const rotatedCalls = [];
      let sessionCallCount = 0;

      fetch.mockImplementation(async (url, init) => {
        if (url === "https://muse.ai/api/session") {
          sessionCallCount += 1;
          if (sessionCallCount === 1) {
            return new Response(
              JSON.stringify({ status: "assigned", vm_id: "vm_42", vm_state: "STOPPED" }),
              {
                status: 200,
                headers: {
                  "Content-Type": "application/json",
                  "Set-Cookie": "hatch_gw=gw_v2; Path=/; Expires=Wed, 21 Oct 2028 07:28:00 GMT",
                },
              }
            );
          }
          return new Response(
            JSON.stringify({ status: "assigned", vm_id: "vm_42", vm_state: "RUNNING" }),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                "Set-Cookie": "hatch_vml=vml_ready; Path=/",
              },
            }
          );
        }
        if (url === "https://muse.ai/api/hatch/vm/wake") {
          expect(init.method).toBe("POST");
          expect(init.headers.Cookie).toContain("hatch_gw=gw_v2");
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Set-Cookie": "hatch_vml=vml_waking; Path=/",
            },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const res = await renewSession("hatch_sess=s1; hatch_gw=gw_v1", {
        wakeVm: true,
        confirmVmRunning: true,
        confirmSeconds: 2,
        pollIntervalMs: 10,
        onCookieRotated: (hdr) => rotatedCalls.push(hdr),
      });

      expect(res.meta).toMatchObject({
        session_status: "assigned",
        vm_id: "vm_42",
        vm_state: "RUNNING",
        vm_wake_ok: true,
      });
      expect(res.jar).toEqual({
        hatch_sess: "s1",
        hatch_gw: "gw_v2",
        hatch_vml: "vml_ready",
      });
      expect(res.cookieExpires.hatch_gw).toBeGreaterThan(0);
      expect(rotatedCalls).toHaveLength(1);
      expect(rotatedCalls[0]).toContain("hatch_vml=vml_ready");
    });

    it("throws MuseWebAuthError on HTTP 401/403", async () => {
      fetch.mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }));
      await expect(renewSession("hatch_sess=expired")).rejects.toBeInstanceOf(MuseWebAuthError);
    });

    it("formats __Host-* cookies with url (never domain/path) in toMuseCookies & browserPool.parseCookieString, and polls confirmVmRunning even on non-2xx wake", async () => {
      const actualPool = await vi.importActual("open-sse/services/browserPool.js");
      const rawCookieHeader =
        "__Host-hatch_one_tap=onetap_tok; hatch_sess=sess_1; hatch_native_auth_device=dev_1";

      const museCookies = toMuseCookies(rawCookieHeader, { "__Host-hatch_one_tap": 1900000000 });
      const hostCookie = museCookies.find((c) => c.name === "__Host-hatch_one_tap");
      const sessCookie = museCookies.find((c) => c.name === "hatch_sess");

      expect(hostCookie).toEqual({
        name: "__Host-hatch_one_tap",
        value: "onetap_tok",
        url: "https://muse.ai",
        secure: true,
        httpOnly: false,
        sameSite: "Lax",
        expires: 1900000000,
      });
      expect(hostCookie).not.toHaveProperty("domain");
      expect(hostCookie).not.toHaveProperty("path");
      expect(sessCookie).toMatchObject({
        name: "hatch_sess",
        domain: ".muse.ai",
        path: "/",
      });

      const poolCookies = actualPool.parseCookieString(rawCookieHeader, ".muse.ai");
      const poolHostCookie = poolCookies.find((c) => c.name === "__Host-hatch_one_tap");
      expect(poolHostCookie).toEqual({
        name: "__Host-hatch_one_tap",
        value: "onetap_tok",
        url: "https://muse.ai",
        expires: -1,
        httpOnly: false,
        secure: true,
        sameSite: "Lax",
      });
      expect(poolHostCookie).not.toHaveProperty("domain");
      expect(poolHostCookie).not.toHaveProperty("path");

      // Also verify confirmVmRunning still polls /api/session when /api/hatch/vm/wake returns HTTP 500
      let sessionPollCalls = 0;
      fetch.mockImplementation(async (url) => {
        if (url === "https://muse.ai/api/session") {
          sessionPollCalls += 1;
          return Response.json({
            status: "assigned",
            vm_id: "vm_99",
            vm_state: sessionPollCalls === 1 ? "STOPPED" : "RUNNING",
          });
        }
        if (url === "https://muse.ai/api/hatch/vm/wake") {
          return new Response("wake busy", { status: 500 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const renewed = await renewSession("hatch_sess=sess_1", {
        wakeVm: true,
        confirmVmRunning: true,
        confirmSeconds: 2,
        pollIntervalMs: 10,
      });
      expect(renewed.meta.vm_wake_ok).toBe(false);
      expect(renewed.meta.vm_state).toBe("RUNNING");
      expect(sessionPollCalls).toBe(2);
    });
  });

  describe("3. DOM Scripts & Multilingual Quota Parser (dom.js)", () => {
    it("parses English, zh-CN, zh-TW, live 1B tokens dialog, and Next.js RSC Flight subscription payload", () => {
      const en = dom.parseMuseUsageText(
        "Account Settings\nPro plan\nWeekly limit\n35% used\nWeekly limit resets on Monday\nAdditional tokens 10% used (900 left)"
      );
      expect(en).toEqual({
        plan: "Pro plan",
        weeklyUsedPct: 35,
        resetsAt: "Monday",
        extraUsedPct: 10,
        extraLeft: 900,
        extraLeftLabel: "900 left",
        extraNeverExpires: false,
        found: true,
      });

      const zhCn = dom.parseMuseUsageText(
        "当前套餐：专业版\n每周限额\n已使用 42%\n每周限额将于周一 08:00 重置\n额外代币（剩余 1,250）"
      );
      expect(zhCn).toEqual({
        plan: "专业版",
        weeklyUsedPct: 42,
        resetsAt: "周一 08:00",
        extraUsedPct: null,
        extraLeft: 1250,
        extraLeftLabel: "剩余 1,250",
        extraNeverExpires: false,
        found: true,
      });

      const zhTw = dom.parseMuseUsageText(
        "當前方案：專業方案\n每週限額\n已使用 18.5%\n每週限額將於週一重置"
      );
      expect(zhTw).toEqual({
        plan: "專業方案",
        weeklyUsedPct: 18.5,
        resetsAt: "週一",
        extraUsedPct: null,
        extraLeft: null,
        extraLeftLabel: null,
        extraNeverExpires: false,
        found: true,
      });

      const liveDialog = dom.parseMuseUsageText(
        "Settings\nAccount\nUsage\nFree plan\nWeekly limit resets on Dec 2\n0% used\nAdditional tokens\nNever expires\n0% used (1B tokens left)\nUpgrade\nLanguage\nEnglish"
      );
      expect(liveDialog).toEqual({
        plan: "Free plan",
        weeklyUsedPct: 0,
        resetsAt: "Dec 2",
        extraUsedPct: 0,
        extraLeft: 1_000_000_000,
        extraLeftLabel: "1B tokens left",
        extraNeverExpires: true,
        found: true,
      });

      const flightLine =
        '0:["$@1",["build1",null]]\n' +
        '1:{"success":true,"subscription":{"subscriptionType":"FREE","tier":{"tierId":"hatch_free","name":"Muse Free","isPaid":false},"usage":{"state":"METERED","percentUsed":0,"resetsAt":1796189946,"quotaStatus":"SUFFICIENT"},"statusSubtitle":"Weekly limit resets on Dec 2","usageRowLabel":"Free plan","usageRowValueLabel":"0% used","topupBalance":40000000,"topupTotal":40000000,"topupRowLabel":"Additional tokens","topupRowValueLabel":"0% used (1B tokens left)"}}';
      const parsedFlight = dom.parseMuseSubscriptionPayload(flightLine);
      expect(parsedFlight).toEqual({
        plan: "Free plan",
        tierName: "Muse Free",
        weeklyUsedPct: 0,
        resetAtIso: new Date(1796189946 * 1000).toISOString(),
        resetsAt: "Dec 2",
        extraUsedPct: 0,
        extraLeft: 1_000_000_000,
        extraLeftLabel: "1B tokens left",
        extraNeverExpires: true,
        found: true,
      });
    });

    it("generates syntactically valid in-page scripts for all DOM helpers", () => {
      const scripts = [
        dom.PAGE_STATE,
        dom.CHAT_STATE,
        dom.readChatStateScript("muw-req-123"),
        dom.DENY_APPROVALS,
        dom.LAST_BUBBLE_MEDIA,
        dom.fillInputScript("hello `world`\nline 2"),
        dom.CLICK_SEND,
        dom.INPUT_EMPTY,
        dom.attachFileScript("YWJj", "application/pdf", "spec.pdf"),
        dom.fetchAsBase64Script("blob:https://muse.ai/123"),
        dom.QUOTA_SETTINGS_ENTRY,
        dom.QUOTA_MENU_ITEM,
        dom.QUOTA_DIALOG_TEXT,
      ];
      for (const expr of scripts) {
        expect(() => new Function(`return ${expr};`)).not.toThrow();
      }

      const directSelectorsMatch = /const directSelectors = \[\s*([\s\S]*?)\];/.exec(
        dom.QUOTA_SETTINGS_ENTRY
      );
      expect(directSelectorsMatch).not.toBeNull();
      expect(directSelectorsMatch[1].trim().startsWith("'[data-testid=\"hatch-dock-more\"]'")).toBe(
        true
      );
    });
  });

  describe("4. Session Isolation, Resilient Delta-Sync, Tool Calling, Auto-Repair & Multimodal", () => {
    const baseCreds = {
      connectionId: "conn-muse-1",
      apiKey: "hatch_sess=sess_tok_alpha; hatch_native_auth_device=dev_tok_alpha",
    };

    const sampleTools = [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read local file",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      },
    ];

    it("isolates single-turn requests when explicitSessionId is null (no cross-session leakage)", async () => {
      const harness = createMockMuseBrowserHarness({
        replyQueue: ["Reply A", "Reply B"],
      });
      const executor = new MuseWebExecutor();

      const res1 = await executor.execute({
        model: "muse-chat",
        body: {
          messages: [{ role: "user", content: "Independent question one" }],
          _pollIntervalMs: 5,
          _threadUrlSettleMs: 0,
        },
        stream: false,
        credentials: baseCreds,
        explicitSessionId: null,
      });
      expect(res1.response.status).toBe(200);
      expect(res1.response.headers.get("x-9router-muse-session-mode")).toBe("full");

      const res2 = await executor.execute({
        model: "muse-chat",
        body: {
          messages: [{ role: "user", content: "Independent question two" }],
          _pollIntervalMs: 5,
          _threadUrlSettleMs: 0,
        },
        stream: false,
        credentials: baseCreds,
        explicitSessionId: null,
      });
      expect(res2.response.status).toBe(200);
      expect(res2.response.headers.get("x-9router-muse-session-mode")).toBe("full");
      expect(harness.gotoUrls).toEqual([
        "https://muse.ai/thread/new",
        "https://muse.ai/thread/new",
      ]);
    });

    it("runs Turn 1 (full) -> Turn 2 (resilient delta) on the same warm threadUrl, preserves _nonce, and deduplicates attachments", async () => {
      let capturedTurn1Nonce = "";
      const pngDataUrl =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      const pdfDataUrl = "data:application/pdf;base64,JVBERi0xLjQK";

      const harness = createMockMuseBrowserHarness({
        threadIdPrefix: "t_delta",
        replyQueue: [
          (prompt) => {
            const m = /"_nonce":\s*"([^"]+)"/.exec(prompt);
            capturedTurn1Nonce = m ? m[1] : "";
            return `<tool>{"name": "read_file", "arguments": {"path": "README.md"}, "_nonce": "${capturedTurn1Nonce}"}</tool>`;
          },
          "Summary of README and attached PDF complete.",
        ],
      });

      const executor = new MuseWebExecutor();

      // Turn 1 (Full): system + user + PNG attachment + tools
      const turn1Res = await executor.execute({
        model: "muse-chat",
        body: {
          messages: [
            {
              role: "system",
              content: "You are a coding assistant.\nCurrent date: 2026-11-29T01:00:00Z\n<system-reminder>v1</system-reminder>",
            },
            {
              role: "user",
              content: [
                { type: "text", text: "Inspect README.md and this screenshot" },
                { type: "image_url", image_url: { url: pngDataUrl } },
              ],
            },
          ],
          tools: sampleTools.map((t) => ({ ...t, function: { ...t.function } })),
          _pollIntervalMs: 5,
          _attachSettleMs: 0,
          _threadUrlSettleMs: 0,
        },
        stream: false,
        credentials: baseCreds,
        explicitSessionId: "sess-delta-1",
      });

      expect(turn1Res.response.status).toBe(200);
      expect(turn1Res.response.headers.get("x-9router-muse-session-mode")).toBe("full");
      expect(turn1Res.response.headers.get("x-9router-muse-thread-id")).toBe("t_delta_1");
      const turn1Json = await turn1Res.response.json();
      expect(turn1Json.choices[0].finish_reason).toBe("tool_calls");
      expect(turn1Json.choices[0].message.tool_calls[0]).toMatchObject({
        type: "function",
        function: { name: "read_file", arguments: '{"path":"README.md"}' },
      });
      expect(turn1Json.choices[0].message.tool_calls[0].id).toMatch(/^muw-/);
      expect(turn1Json.usage.prompt_tokens).toBeGreaterThan(0);
      expect(turn1Json.usage.skipContextBuffer).toBe(true);
      expect(harness.attachedFiles).toHaveLength(1);

      // Turn 2 (Delta): system timestamp + <system-reminder> changed, tool output returned, plus new PDF!
      const turn2Res = await executor.execute({
        model: "muse-chat",
        body: {
          messages: [
            {
              role: "system",
              content: "You are a coding assistant.\nCurrent date: 2026-11-29T02:15:00Z\n<system-reminder>v2</system-reminder>",
            },
            {
              role: "user",
              content: [
                { type: "text", text: "Inspect README.md and this screenshot" },
                { type: "image_url", image_url: { url: pngDataUrl } },
              ],
            },
            {
              role: "assistant",
              content: null,
              tool_calls: turn1Json.choices[0].message.tool_calls,
            },
            {
              role: "tool",
              tool_call_id: turn1Json.choices[0].message.tool_calls[0].id,
              content: "# Project README\nFull architecture notes",
            },
            {
              role: "user",
              content: [
                { type: "text", text: "Also check this PDF spec" },
                { type: "image_url", image_url: { url: pngDataUrl } }, // duplicate hash — should be skipped!
                {
                  type: "file",
                  file: { filename: "spec.pdf", file_data: pdfDataUrl, mime_type: "application/pdf" },
                },
              ],
            },
          ],
          tools: sampleTools.map((t) => ({ ...t, function: { ...t.function } })),
          _pollIntervalMs: 5,
          _attachSettleMs: 0,
          _threadUrlSettleMs: 0,
        },
        stream: false,
        credentials: baseCreds,
        explicitSessionId: "sess-delta-1",
      });

      expect(turn2Res.response.status).toBe(200);
      expect(turn2Res.response.headers.get("x-9router-muse-session-mode")).toBe("delta");
      expect(turn2Res.response.headers.get("x-9router-muse-thread-id")).toBe("t_delta_1");
      // Warm tab was already on https://muse.ai/thread/t_delta_1 -> zero extra page.goto calls!
      expect(harness.gotoUrls).toEqual(["https://muse.ai/thread/new"]);
      // Sent prompt on Turn 2 only contains delta (not "Inspect README.md") and preserves Turn 1 _nonce
      expect(harness.sentPrompts[1]).not.toContain("Inspect README.md");
      expect(harness.sentPrompts[1]).toContain(capturedTurn1Nonce);
      // Only the new PDF was attached on Turn 2; duplicate PNG was skipped
      expect(harness.attachedFiles).toHaveLength(2);
      expect(harness.attachedFiles[1]).toEqual({
        filename: "spec.pdf",
        mime: "application/pdf",
      });

      // Turn 3 (Resilient Delta): OpenCode prunes Turn 2 tool output -> skeleton hash still matches!
      harness.sentPrompts.length = 0;
      const turn3Res = await executor.execute({
        model: "muse-chat",
        body: {
          messages: [
            {
              role: "system",
              content: "You are a coding assistant.\nCurrent date: 2026-11-29T03:00:00Z",
            },
            {
              role: "user",
              content: [
                { type: "text", text: "Inspect README.md and this screenshot" },
                { type: "image_url", image_url: { url: pngDataUrl } },
              ],
            },
            {
              role: "assistant",
              content: null,
              tool_calls: turn1Json.choices[0].message.tool_calls,
            },
            {
              role: "tool",
              tool_call_id: turn1Json.choices[0].message.tool_calls[0].id,
              content: "[Old tool result cleared by client]",
            },
            {
              role: "user",
              content: [
                { type: "text", text: "Also check this PDF spec" },
                { type: "image_url", image_url: { url: pngDataUrl } },
                {
                  type: "file",
                  file: { filename: "spec.pdf", file_data: pdfDataUrl, mime_type: "application/pdf" },
                },
              ],
            },
            {
              role: "assistant",
              content: "Summary of README and attached PDF complete.",
            },
            {
              role: "user",
              content: "Great, give me a 1-line conclusion.",
            },
          ],
          tools: sampleTools.map((t) => ({ ...t, function: { ...t.function } })),
          _pollIntervalMs: 5,
          _attachSettleMs: 0,
          _threadUrlSettleMs: 0,
        },
        stream: false,
        credentials: baseCreds,
        explicitSessionId: "sess-delta-1",
      });

      expect(turn3Res.response.status).toBe(200);
      expect(turn3Res.response.headers.get("x-9router-muse-session-mode")).toBe("delta");
      expect(harness.gotoUrls).toEqual(["https://muse.ai/thread/new"]);
    });

    it("performs 1x Auto-Repair in the same thread when <tool> JSON is malformed", async () => {
      let nonce = "";
      const harness = createMockMuseBrowserHarness({
        threadIdPrefix: "t_repair",
        replyQueue: [
          (prompt) => {
            nonce = /"_nonce":\s*"([^"]+)"/.exec(prompt)?.[1] || "";
            return `<tool>{"name": "read_file", "arguments": {"path": "broken.js"</tool>`;
          },
          () => `<tool>{"name": "read_file", "arguments": {"path": "fixed.js"}, "_nonce": "${nonce}"}</tool>`,
        ],
      });

      const executor = new MuseWebExecutor();
      const res = await executor.execute({
        model: "muse-chat",
        body: {
          messages: [{ role: "user", content: "Read fixed.js" }],
          tools: sampleTools.map((t) => ({ ...t, function: { ...t.function } })),
          _pollIntervalMs: 5,
          _threadUrlSettleMs: 0,
        },
        stream: false,
        credentials: baseCreds,
        explicitSessionId: "sess-repair-1",
      });

      expect(res.response.status).toBe(200);
      expect(res.response.headers.get("x-9router-muse-tool-repaired")).toBe("1");
      expect(harness.sentPrompts).toHaveLength(2);
      expect(harness.gotoUrls).toEqual(["https://muse.ai/thread/new"]);

      const json = await res.response.json();
      expect(json.choices[0].finish_reason).toBe("tool_calls");
      expect(json.choices[0].message.tool_calls[0].function).toEqual({
        name: "read_file",
        arguments: '{"path":"fixed.js"}',
      });
    });

    it("falls back to Full Handoff with compactHandoffMessages + <active_task_anchor> on account failover or deleted thread", async () => {
      const bigContent = "X".repeat(40000);
      const multiTurnMessages = [
        { role: "user", content: "Refactor authentication module in src/auth.js" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "read_file", arguments: '{"path":"src/auth.js"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: bigContent },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_2",
              type: "function",
              function: { name: "edit_file", arguments: '{"path":"src/auth.js"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_2", content: "Updated src/auth.js" },
        { role: "assistant", content: "Applied initial refactor." },
        { role: "user", content: "Check src/session.js next" },
        { role: "assistant", content: "Checked src/session.js." },
        { role: "user", content: "Verify edge cases" },
        { role: "assistant", content: "Edge cases verified." },
        { role: "user", content: "Check types" },
        { role: "assistant", content: "Types look clean." },
        { role: "user", content: "Now run verification steps" },
      ];

      // Pre-save conversation on conn-muse-1 pointing to a deleted thread (redirects to /thread/new)
      const prefix = multiTurnMessages.slice(0, 5);
      saveMuseConversationState("sess-heal-1", {
        connectionId: "conn-muse-1",
        threadUrl: "https://muse.ai/thread/deleted_999",
        turnIndex: 2,
        sentNonSystemCount: 5,
        sentNonSystemHash: "stale_hash",
      });
      void prefix;

      const harness = createMockMuseBrowserHarness({
        redirectSavedThreadToNew: true,
        replyQueue: ["Self-healed on conn-muse-1!", "Recovered on failover conn-muse-2!"],
      });

      const executor = new MuseWebExecutor();

      // 1. Failover to conn-muse-2 -> runs Full Handoff with compactHandoffMessages + <active_task_anchor>
      const res = await executor.execute({
        model: "muse-chat",
        body: {
          messages: multiTurnMessages,
          tools: sampleTools.map((t) => ({ ...t, function: { ...t.function } })),
          _pollIntervalMs: 5,
          _threadUrlSettleMs: 0,
        },
        stream: false,
        credentials: {
          connectionId: "conn-muse-2",
          apiKey: "hatch_sess=sess_tok_beta; hatch_native_auth_device=dev_tok_beta",
        },
        explicitSessionId: "sess-heal-1",
      });

      expect(res.response.status).toBe(200);
      expect(res.response.headers.get("x-9router-muse-session-mode")).toBe("full");
      expect(harness.sentPrompts[0]).toContain("<active_task_anchor>");
      expect(harness.sentPrompts[0]).toContain("src/auth.js");
      expect(harness.sentPrompts[0]).toContain("Superseded earlier read");
      expect(harness.sentPrompts[0].length).toBeLessThan(10000);

      // 2. Explicit thread_url pointing to deleted thread -> self-heals Delta/Stateful -> Full on /thread/new!
      const healRes = await executor.execute({
        model: "muse-chat",
        body: {
          thread_url: "https://muse.ai/thread/deleted_999",
          messages: [{ role: "user", content: "Continue after thread deletion" }],
          _pollIntervalMs: 5,
          _threadUrlSettleMs: 0,
        },
        stream: false,
        credentials: baseCreds,
        explicitSessionId: "sess-heal-2",
      });
      expect(healRes.response.status).toBe(200);
      expect(healRes.response.headers.get("x-9router-muse-session-mode")).toBe("full");
      expect(harness.gotoUrls).toContain("https://muse.ai/thread/deleted_999");
    });
  });

  describe("5. Disk Persistence & Usage Tracker (sessionStore.js + usage/muse-web.js)", () => {
    it("persists session metadata atomically to disk without storing raw chat messages or cookies", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-session-test-"));
      const persistFile = path.join(tmpDir, "muse-web-sessions.json");

      try {
        configureMuseSessionStorePersistenceForTests(persistFile);
        saveMuseConversationState("sess-disk-1", {
          connectionId: "conn-disk-A",
          threadUrl: "https://muse.ai/thread/t_persisted_77",
          turnIndex: 3,
          sentNonSystemCount: 4,
          sentNonSystemHash: "h_exact",
          sentSkeletonHash: "h_skel",
          systemHash: "h_sys",
          toolsHash: "h_tools",
          toolNonce: "nonce77",
          uploadedMediaHashes: ["img_hash_1"],
          fallbackBody: {
            messages: [{ role: "user", content: "SUPER_SECRET_USER_PROMPT_DO_NOT_SAVE" }],
          },
        });

        expect(flushMuseSessionStoreToDisk()).toBe(true);
        const rawJson = fs.readFileSync(persistFile, "utf8");
        expect(rawJson).not.toContain("SUPER_SECRET_USER_PROMPT_DO_NOT_SAVE");
        expect(rawJson).not.toContain("hatch_sess");

        // Simulate process restart
        resetMuseSessionStoreForTests();
        configureMuseSessionStorePersistenceForTests(persistFile);

        expect(getPinnedMuseConnectionId("sess-disk-1")).toBe("conn-disk-A");
        const restored = getMuseConversationState("sess-disk-1", "conn-disk-A");
        expect(restored).toMatchObject({
          connectionId: "conn-disk-A",
          threadUrl: "https://muse.ai/thread/t_persisted_77",
          turnIndex: 3,
          sentNonSystemCount: 4,
          sentSkeletonHash: "h_skel",
          toolNonce: "nonce77",
          uploadedMediaHashes: ["img_hash_1"],
        });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("scrapes Weekly limit + Tokens (24h) when idle and returns cached snapshot without competing when account is busy", async () => {
      const harness = createMockMuseBrowserHarness({
        quotaDialogText:
          "Pro plan\nWeekly limit\n25% used\nWeekly limit resets on Sunday\nAdditional tokens (500 left)",
      });

      const connection = {
        id: "conn-usage-1",
        provider: "muse-web",
        apiKey: "hatch_sess=sess_tok_alpha; hatch_native_auth_device=dev_tok_alpha",
      };
      const localTokenStats = {
        tokens24h: 12400,
        promptTokens24h: 10000,
        completionTokens24h: 2400,
        requests24h: 6,
      };

      const usage = await getMuseWebUsage(connection, null, {
        force: true,
        localTokenStats,
      });

      expect(usage.sessionExpired).toBe(false);
      expect(usage.plan).toBe("Pro plan");
      expect(usage.quotas["Weekly limit"]).toMatchObject({
        used: 25,
        total: 100,
        remainingPercentage: 75,
        unit: "%",
        resetLabel: "Sunday",
        extraLeft: 500,
      });
      expect(usage.quotas["Tokens (24h)"]).toMatchObject({
        used: 12400,
        isUsageCounter: true,
        counterLabel: "6 reqs",
      });
      expect(harness.pressedKeys).toContain("Escape");

      // Simulate active chat turn holding the account lease -> force=true still returns cached snapshot immediately!
      const accountKey = resolveMuseAccountKey(connection.id, connection.apiKey);
      const releaseLease = await acquireAccountLease(accountKey);
      try {
        const busyUsage = await getMuseWebUsage(connection, null, {
          force: true,
          localTokenStats,
        });
        expect(busyUsage.plan).toBe("Pro plan");
        expect(busyUsage.quotas["Weekly limit"].remainingPercentage).toBe(75);
      } finally {
        releaseLease();
      }
    });

    it("retries QUOTA_MENU_ITEM up to 2 times when the dock popover menu is still animating", async () => {
      const harness = createMockMuseBrowserHarness({
        quotaDialogText: "Pro plan\nWeekly limit\n40% used\nWeekly limit resets on Tuesday",
        quotaMenuSequence: [
          { ok: false },
          { ok: false },
          { ok: true, clicked: "Settings" },
        ],
        requireMenuSuccessForDialog: true,
      });

      const connection = {
        id: "conn-usage-retry",
        provider: "muse-web",
        apiKey: "hatch_sess=sess_tok_retry; hatch_native_auth_device=dev_tok_retry",
      };

      const usage = await getMuseWebUsage(connection, null, { force: true });
      expect(harness.getQuotaMenuCallCount()).toBe(3);
      expect(usage.sessionExpired).toBe(false);
      expect(usage.plan).toBe("Pro plan");
      expect(usage.quotas["Weekly limit"]).toMatchObject({
        used: 40,
        remainingPercentage: 60,
        resetLabel: "Tuesday",
      });
      expect(harness.pressedKeys).toContain("Escape");
    });

    it("clicks Radix dock/menu via page.mouse.click(x, y), merges RSC Flight resetAtIso, emits 1B Additional tokens, and normalizes via parseQuotaData", async () => {
      const flightText =
        '1:{"success":true,"subscription":{"subscriptionType":"FREE","tier":{"tierId":"hatch_free","name":"Muse Free","isPaid":false},"usage":{"state":"METERED","percentUsed":0,"resetsAt":1796189946,"quotaStatus":"SUFFICIENT"},"statusSubtitle":"Weekly limit resets on Dec 2","usageRowLabel":"Free plan","usageRowValueLabel":"0% used","topupBalance":40000000,"topupTotal":40000000,"topupRowLabel":"Additional tokens","topupRowValueLabel":"0% used (1B tokens left)"}}';

      const harness = createMockMuseBrowserHarness({
        enableMouseClick: true,
        flightPayloadText: flightText,
        quotaDialogText:
          "Usage\nFree plan\nWeekly limit resets on Dec 2\n0% used\nAdditional tokens\nNever expires\n0% used (1B tokens left)\nLanguage\nEnglish",
      });

      const connection = {
        id: "conn-usage-live-1b",
        provider: "muse-web",
        apiKey:
          "__Host-hatch_one_tap=onetap_1; hatch_sess=sess_live_1b; hatch_native_auth_device=dev_live_1b",
      };
      const localTokenStats = {
        tokens24h: 4820,
        promptTokens24h: 3600,
        completionTokens24h: 1220,
        requests24h: 3,
      };

      const usage = await getMuseWebUsage(connection, null, {
        force: true,
        localTokenStats,
      });

      expect(harness.mouseClicks).toEqual([
        { x: 42, y: 740 },
        { x: 118, y: 682 },
      ]);
      expect(usage.sessionExpired).toBe(false);
      expect(usage.plan).toBe("Free plan");
      expect(usage.quotas["Weekly limit"]).toMatchObject({
        used: 0,
        total: 100,
        remainingPercentage: 100,
        unit: "%",
        resetAt: new Date(1796189946 * 1000).toISOString(),
        resetLabel: "Dec 2",
      });
      expect(usage.quotas["Additional tokens"]).toMatchObject({
        used: 0,
        total: 100,
        remainingPercentage: 100,
        unit: "%",
        emptyMessage: "1B tokens left · Never expires",
        neverExpires: true,
      });
      expect(usage.quotas["Tokens (24h)"]).toMatchObject({
        used: 4820,
        isUsageCounter: true,
        counterLabel: "3 reqs",
      });

      // Verify ProviderLimits/utils.js parseQuotaData("muse-web", usage) preserves fields & strict order
      const shuffledUsage = {
        ...usage,
        quotas: {
          "Tokens (24h)": usage.quotas["Tokens (24h)"],
          "Additional tokens": usage.quotas["Additional tokens"],
          "Weekly limit": usage.quotas["Weekly limit"],
        },
      };
      const uiRows = parseQuotaData("muse-web", shuffledUsage);
      expect(uiRows.map((r) => r.name)).toEqual([
        "Weekly limit",
        "Additional tokens",
        "Tokens (24h)",
      ]);
      expect(uiRows[0]).toMatchObject({
        name: "Weekly limit",
        remainingPercentage: 100,
        unit: "%",
        resetAt: new Date(1796189946 * 1000).toISOString(),
      });
      expect(uiRows[1]).toMatchObject({
        name: "Additional tokens",
        remainingPercentage: 100,
        unit: "%",
        emptyMessage: "1B tokens left · Never expires",
        neverExpires: true,
      });
      expect(uiRows[2]).toMatchObject({
        name: "Tokens (24h)",
        isUsageCounter: true,
        used: 4820,
        counterLabel: "3 reqs",
        remainingPercentage: 100,
        unit: "tokens",
      });
    });
  });

  describe("6. Warm-tab multi-turn (Keep session off/on) & lease resilience", () => {
    const baseCreds = {
      connectionId: "conn-muse-warm",
      apiKey: "hatch_sess=sess_tok_warm; hatch_native_auth_device=dev_tok_warm",
    };

    const turnBody = (messages, extra = {}) => ({
      messages,
      _pollIntervalMs: 5,
      _attachSettleMs: 0,
      _threadUrlSettleMs: 0,
      ...extra,
    });

    it(
      "runs 3 consecutive full turns on the SAME warm tab for /thread/new while a stale draft " +
        "and a still-generating composer are present (Keep session off)",
      async () => {
        const harness = createMockMuseBrowserHarness({
          threadIdPrefix: "t_off",
          replyQueue: ["OFF1", "OFF2", "OFF3"],
          reuseAgentBubble: true,
          composerGeneratingPolls: 2,
          leftoverDraft: "STALE DRAFT from turn 0",
        });
        const executor = new MuseWebExecutor();

        for (let i = 1; i <= 3; i += 1) {
          const res = await executor.execute({
            model: "muse-chat",
            body: turnBody([{ role: "user", content: `Reply with exactly OFF${i}` }]),
            stream: false,
            credentials: baseCreds,
            explicitSessionId: null,
          });
          expect(res.response.status).toBe(200);
          expect(res.response.headers.get("x-9router-muse-session-mode")).toBe("full");
          const json = await res.response.json();
          expect(json.choices[0].message.content).toBe(`OFF${i}`);
        }

        // Warm tab reuse: one page for all three turns, one navigation per turn.
        expect(harness.pages).toHaveLength(1);
        expect(harness.gotoUrls).toEqual([
          "https://muse.ai/thread/new",
          "https://muse.ai/thread/new",
          "https://muse.ai/thread/new",
        ]);
        expect(harness.sentPrompts).toHaveLength(3);
        // The leftover draft must be cleared before typing, never prepended.
        for (const prompt of harness.sentPrompts) {
          expect(prompt).not.toContain("STALE DRAFT");
          expect(prompt.trim()).toMatch(/^Reply with exactly OFF\d$/);
        }
        expect(isAccountBusy(resolveMuseAccountKey(baseCreds.connectionId, baseCreds.apiKey))).toBe(
          false
        );
      },
      30000
    );

    it(
      "keeps polling the composer when COMPOSER_STATE throws during an SPA navigation, then sends " +
        "cleanly without the leftover draft and without exceeding COMPOSER_IDLE_TIMEOUT_MS",
      async () => {
        const harness = createMockMuseBrowserHarness({
          threadIdPrefix: "t_throwing",
          replyQueue: ["NAV1", "NAV2"],
          // The SPA detaches the document while swapping to the new thread route.
          composerStateThrows: 3,
          leftoverDraft: "STALE NAV DRAFT",
        });
        const executor = new MuseWebExecutor();

        const startedAt = Date.now();
        for (let i = 1; i <= 2; i += 1) {
          const res = await executor.execute({
            model: "muse-chat",
            body: turnBody([{ role: "user", content: `Reply with exactly NAV${i}` }]),
            stream: false,
            credentials: baseCreds,
            explicitSessionId: null,
          });
          expect(res.response.status).toBe(200);
          const json = await res.response.json();
          expect(json.choices[0].message.content).toBe(`NAV${i}`);
        }
        const elapsed = Date.now() - startedAt;

        // Turn 1 must have retried through every throwing probe instead of bailing out
        // on the first one, and it must stay well inside the idle-wait budget.
        expect(harness.composerProbeLog.filter((p) => p.threw).length).toBeGreaterThanOrEqual(3);
        expect(elapsed).toBeLessThan(COMPOSER_IDLE_TIMEOUT_MS);
        expect(harness.sentPrompts).toHaveLength(2);
        for (const prompt of harness.sentPrompts) {
          expect(prompt).not.toContain("STALE NAV DRAFT");
        }
        expect(harness.gotoUrls).toEqual([
          "https://muse.ai/thread/new",
          "https://muse.ai/thread/new",
        ]);
        expect(harness.pages).toHaveLength(1);
        expect(isAccountBusy(resolveMuseAccountKey(baseCreds.connectionId, baseCreds.apiKey))).toBe(
          false
        );
      },
      30000
    );

    it(
      "runs 3 turns on the same threadUrl in delta mode with the assistant bubble node reused " +
        "(Keep session on)",
      async () => {
        const harness = createMockMuseBrowserHarness({
          threadIdPrefix: "t_on",
          replyQueue: ["ON1", "ON2", "ON3"],
          reuseAgentBubble: true,
        });
        const executor = new MuseWebExecutor();
        const sessionId = "warm-delta-session";
        const history = [];
        const modes = [];

        for (let i = 1; i <= 3; i += 1) {
          history.push({ role: "user", content: `Turn ${i}: reply with exactly ON${i}` });
          const res = await executor.execute({
            model: "muse-chat",
            body: turnBody([...history]),
            stream: false,
            credentials: baseCreds,
            explicitSessionId: sessionId,
          });
          expect(res.response.status).toBe(200);
          modes.push(res.response.headers.get("x-9router-muse-session-mode"));
          const json = await res.response.json();
          const reply = json.choices[0].message.content;
          expect(reply).toBe(`ON${i}`);
          history.push({ role: "assistant", content: reply });
        }

        expect(modes).toEqual(["full", "delta", "delta"]);
        // Only turn 1 navigates; turns 2-3 stay on the saved threadUrl.
        expect(harness.gotoUrls).toEqual(["https://muse.ai/thread/new"]);
        expect(harness.pages).toHaveLength(1);
        expect(harness.sentPrompts).toHaveLength(3);
        expect(isAccountBusy(resolveMuseAccountKey(baseCreds.connectionId, baseCreds.apiKey))).toBe(
          false
        );
      },
      30000
    );

    it(
      "does not wedge the account lease when the client aborts mid-turn, and the next two turns succeed",
      async () => {
        const accountKey = resolveMuseAccountKey(baseCreds.connectionId, baseCreds.apiKey);
        const controller = new AbortController();
        const harness = createMockMuseBrowserHarness({
          threadIdPrefix: "t_abort",
          replyQueue: ["ABORTED1", "AFTER1", "AFTER2"],
          onSend: ({ turn }) => {
            if (turn === 1) controller.abort(new DOMException("client gone", "AbortError"));
          },
        });
        const executor = new MuseWebExecutor();

        await expect(
          executor.execute({
            model: "muse-chat",
            body: turnBody([{ role: "user", content: "Reply with exactly ABORTED1" }]),
            stream: false,
            credentials: baseCreds,
            explicitSessionId: null,
            signal: controller.signal,
          })
        ).rejects.toThrow(/client gone|aborted/i);

        // The aborted turn must release the per-account lease.
        expect(isAccountBusy(accountKey)).toBe(false);

        for (const label of ["AFTER1", "AFTER2"]) {
          const res = await executor.execute({
            model: "muse-chat",
            body: turnBody([{ role: "user", content: `Reply with exactly ${label}` }]),
            stream: false,
            credentials: baseCreds,
            explicitSessionId: null,
          });
          expect(res.response.status).toBe(200);
          const json = await res.response.json();
          expect(json.choices[0].message.content).toBe(label);
          expect(isAccountBusy(accountKey)).toBe(false);
        }

        // The aborted turn discards its tab, so the recovery turns open a fresh page
        // and reuse it from then on.
        expect(harness.pages.length).toBeGreaterThanOrEqual(2);
        expect(harness.gotoUrls.filter((u) => u === "https://muse.ai/thread/new").length).toBeGreaterThanOrEqual(2);
      },
      30000
    );

    it(
      "releases the lease after a first-token timeout so the following turn still answers",
      async () => {
        const accountKey = resolveMuseAccountKey(baseCreds.connectionId, baseCreds.apiKey);
        const harness = createMockMuseBrowserHarness({
          threadIdPrefix: "t_timeout",
          replyQueue: ["", "RECOVERED"],
        });
        const executor = new MuseWebExecutor();

        const timedOut = await executor.execute({
          model: "muse-chat",
          body: turnBody([{ role: "user", content: "Reply with exactly NEVER" }], {
            _firstTokenTimeoutMs: 120,
          }),
          stream: false,
          credentials: baseCreds,
          explicitSessionId: null,
        });
        expect(timedOut.response.status).toBe(504);
        expect(isAccountBusy(accountKey)).toBe(false);

        const recovered = await executor.execute({
          model: "muse-chat",
          body: turnBody([{ role: "user", content: "Reply with exactly RECOVERED" }]),
          stream: false,
          credentials: baseCreds,
          explicitSessionId: null,
        });
        expect(recovered.response.status).toBe(200);
        const json = await recovered.response.json();
        expect(json.choices[0].message.content).toBe("RECOVERED");
        expect(isAccountBusy(accountKey)).toBe(false);
        expect(harness.pages.length).toBeGreaterThanOrEqual(1);
      },
      30000
    );

    it("hands the lease to the next waiter and ignores a late double release", async () => {
      const { ACCOUNT_LEASE_WAIT_TIMEOUT_MS } = await import(
        "open-sse/executors/muse-web/tabPool.js"
      );
      const accountKey = `conn:lease-${Math.random().toString(16).slice(2)}`;

      const releaseA = await acquireAccountLease(accountKey);
      expect(isAccountBusy(accountKey)).toBe(true);

      const pendingB = acquireAccountLease(accountKey);
      releaseA();
      expect(isAccountBusy(accountKey)).toBe(true); // B took over, not free yet

      const releaseB = await pendingB;
      expect(isAccountBusy(accountKey)).toBe(true);
      releaseA(); // late, must not unlock B
      expect(isAccountBusy(accountKey)).toBe(true);
      releaseB();
      releaseB(); // idempotent
      expect(isAccountBusy(accountKey)).toBe(false);

      // A waiter that never gets the lock surfaces a lease timeout, not an endless hang.
      vi.useFakeTimers();
      try {
        const held = await acquireAccountLease(`${accountKey}-timeout`);
        const waiting = acquireAccountLease(`${accountKey}-timeout`);
        const assertion = expect(waiting).rejects.toBeInstanceOf(MuseWebLeaseTimeoutError);
        await vi.advanceTimersByTimeAsync(ACCOUNT_LEASE_WAIT_TIMEOUT_MS + 10);
        await assertion;
        held();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
