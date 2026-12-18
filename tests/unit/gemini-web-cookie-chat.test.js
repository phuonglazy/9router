import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getWritableDataDir } from "../../open-sse/utils/writableDataDir.js";
import {
  extractGeminiPsid,
  isGeminiRequestCookieDomain,
  isGoogleCookieDomain,
  normalizeGeminiCookieInput,
  normalizeGeminiValidationCookie,
  parseGeminiCookieMap,
  serializeCookieMap,
} from "../../open-sse/utils/geminiCookies.js";
import { getWebLoginConfig } from "../../open-sse/services/webLoginConfig.js";
import {
  buildBrowserLaunchArgs,
  cancelWebLogin,
  createCdpContext,
  deleteWebLoginProfile,
  formatWin32ArgumentLine,
  getWebLoginStatus,
  harvest,
  quoteWin32Arg,
  startWebLogin,
} from "../../open-sse/services/webLogin.js";
import { resolveSystemChromeExecutable } from "../../open-sse/executors/browserExecutableCheck.js";
import { fetchWebIdentity } from "../../open-sse/services/webIdentity.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import geminiWebRegistry from "../../open-sse/providers/registry/gemini-web.js";
import {
  buildModelExtensionBinHeader,
  buildModelExtensionBinHeaders,
  buildProcessSessionMessage,
  buildProcessSessionSetup,
  FRAME_ANSWERED_MODEL_ID_PATH,
  FRAME_ANSWERED_MODEL_NAME_PATH,
  FRAME_CID_PATH,
  FRAME_COMPLETE_PATH,
  FRAME_RCID_PATH,
  FRAME_RID_PATH,
  FRAME_TEXT_PATH,
  FRAME_THOUGHT_PATH,
  GEMINI_CLIENT_ID,
  MODEL_HEADER_BIN_AUXILIARY,
  MODEL_HEADER_BIN_KEY,
  pbFields,
  pbInt,
  pbIntAt,
  pbMessage,
  pbString,
  pbWalk,
  pbWalkText,
} from "../../open-sse/executors/gemini-web/protobuf.js";
import {
  ACCOUNT_STATUS_AUTO_ONLY,
  ACCOUNT_STATUS_AVAILABLE,
  buildModelHeaders,
  getModelHeaders,
  getModelMode,
  makeSapisidHash,
  MODEL_HEADER_KEY,
  parseAccountModels,
  parseAccountThinkingLevels,
  parseGeminiAppPage,
  parseGoogleFrames,
  resolveClientModelId,
  resolveLegacyModel,
  resolveProcessSessionMode,
  resolveThinkingLevelId,
  splitGeminiThoughtAndAnswer,
  splitPublicModel,
  UNSUPPORTED_PROCESS_SESSION_MODES,
  validateModelAccess,
} from "../../open-sse/executors/gemini-web/protocol.js";
import {
  closeIsolatedResponse,
  GEMINI_MAX_HEADER_SIZE,
  resetGeminiHttpDispatchersForTests,
  setGeminiWebFetchForTests,
} from "../../open-sse/executors/gemini-web/httpClient.js";
import {
  applyResponseSetCookies,
  DELTA_COOLDOWN_MS,
  DELTA_TIMEOUT_THRESHOLD,
  ensureAccountReady,
  getOrCreateAccountState,
  isDeltaCooldownActive,
  recordDeltaSuccess,
  recordDeltaTimeout,
  resetAccountStatesForTests,
  rotateAccountCookies,
} from "../../open-sse/executors/gemini-web/accountState.js";
import {
  clearConnectionConversationState,
  getConversationState,
  getPinnedConnectionId,
  deriveFirstTurnSessionKey,
  resetSessionStoreForTests,
  saveConversationState,
} from "../../open-sse/executors/gemini-web/sessionStore.js";
import {
  computeGeminiStreamDelta,
  extractAttachmentsFromMessages,
  extractWebChannelFrames,
  isTrustedGoogleUploadUrl,
  ModelModeRefusedError,
  runGeminiWebChatTurn,
  runProcessSessionTurn,
  uploadGeminiAttachments,
  uploadGeminiImages,
} from "../../open-sse/executors/gemini-web/webChannel.js";
import { claudeToOpenAIRequest } from "../../open-sse/translator/request/claude-to-openai.js";
import { openaiResponsesToOpenAIRequest } from "../../open-sse/translator/request/openai-responses.js";
import { parseUpstreamError } from "../../open-sse/utils/error.js";
import { buildToolModeResponse } from "../../open-sse/executors/chatgptWebTools.js";
import {
  buildGeminiDeltaPrompt,
  buildGeminiToolPrompt,
  GeminiWebExecutor,
} from "../../open-sse/executors/gemini-web.js";

function buildAppPageHtml({
  email = "user@gmail.com",
  serverToken = "CAMS_server_token_123",
  apiKey = "AIzaSy_test_key_456",
  sid = "-987654321",
  bl = "boq_gemini-web-uiserver_20261125.05_p0",
  snlm0e = null,
} = {}) {
  const fields = [];
  if (sid) fields.push(`"FdrFJe":"${sid}"`);
  if (bl) fields.push(`"cfb2h":"${bl}"`);
  if (snlm0e) fields.push(`"SNlM0e":"${snlm0e}"`);
  if (email) fields.push(`"oPEP7c":"${email}"`);
  if (serverToken) fields.push(`"PI9WOb":"${serverToken}"`);
  if (apiKey) fields.push(`"d2zJAe":"${apiKey}"`);
  return `<html><script>window.WIZ_global_data = {${fields.join(",")}};</script></html>`;
}

function buildOtAQ7bResponse(status = ACCOUNT_STATUS_AVAILABLE) {
  const body = new Array(25).fill(null);
  body[14] = status;
  body[15] = [
    ["fbb127bbb056c959", "4 Hydrogen", "Fast all-around help", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 9, "4 Hydrogen"],
    ["5bf011840784117a", "4 Neon", "Solves complex problems", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 3, "4 Neon"],
    ["9d8ca3786ebdfbea", "4 Carbon", "Advanced math & code", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 8, "4 Carbon"],
  ];
  body[16] = [];
  body[17] = [];
  body[24] = [
    null,
    [
      [
        ["", 9, false, null, "4 Hydrogen", "4 Hydrogen", "x", "y", null, null, false, null, "Everyday help", [], null, null, "Thinking level"],
        [
          [1, "Low", "Fast and efficient", false],
          [4, "Medium", "Balanced depth", false],
          [2, "High", "Extra thorough", false],
        ],
      ],
    ],
  ];
  return JSON.stringify([["wrb.fr", "otAQ7b", JSON.stringify(body)]]);
}

function buildReplyFrameBase64({
  text = null,
  thought = null,
  cid = null,
  rid = null,
  rcid = null,
  answeredModelId = null,
  answeredModelName = null,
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
    if (thought !== null) {
      choiceParts.push(pbMessage(38, pbMessage(1, pbString(1, thought))));
    }
    inner44Parts.push(pbMessage(5, Buffer.concat(choiceParts)));
  }
  if (answeredModelId) inner44Parts.push(pbString(40, answeredModelId));
  if (answeredModelName) inner44Parts.push(pbString(43, answeredModelName));

  const inner1Parts = [];
  if (complete) inner1Parts.push(pbInt(1, 1));
  if (inner44Parts.length > 0) {
    inner1Parts.push(pbMessage(4, pbMessage(4, Buffer.concat(inner44Parts))));
  }

  const root = pbMessage(2, pbMessage(7, pbMessage(1, Buffer.concat(inner1Parts))));
  return root.toString("base64");
}

function wrapWireFrames(base64Frames) {
  return base64Frames
    .map((b64, index) => {
      const chunk = `[[${index + 1},["${b64}"]]]`;
      return `${chunk.length}\n${chunk}`;
    })
    .join("");
}

describe("Gemini Web Cookie Chat, Session Continuity & Multi-Account", () => {
  beforeEach(() => {
    resetAccountStatesForTests();
    resetSessionStoreForTests();
    resetGeminiHttpDispatchersForTests();
  });

  afterEach(() => {
    resetGeminiHttpDispatchersForTests();
    vi.restoreAllMocks();
  });

  describe("1. Cookie normalization & Google domain ordering", () => {
    it("parses JSON array cookie export in file order (last-row-wins across Google domains)", () => {
      const rows = [
        { name: "HSID", value: "stale-hsid", domain: ".google.com", path: "/" },
        { name: "__Secure-1PSID", value: "psid-live", domain: ".google.com", path: "/" },
        { name: "SAPISID", value: "sapisid-old", domain: ".google.com", path: "/" },
        { name: "HSID", value: "live-hsid-vn", domain: ".google.com.vn", path: "/" },
        { name: "SAPISID", value: "sapisid-live", domain: ".google.com.vn", path: "/" },
        { name: "OSID", value: "osid-gemini", domain: "gemini.google.com", path: "/" },
        { name: "NID", value: "ignored-other-domain", domain: ".example.com", path: "/" },
      ];

      const map = parseGeminiCookieMap(JSON.stringify(rows));
      expect(map.get("HSID")).toBe("live-hsid-vn");
      expect(map.get("SAPISID")).toBe("sapisid-live");
      expect(map.get("__Secure-1PSID")).toBe("psid-live");
      expect(map.get("OSID")).toBe("osid-gemini");
      expect(map.has("NID")).toBe(false);

      const header = normalizeGeminiCookieInput(JSON.stringify(rows));
      expect(header).toContain("HSID=live-hsid-vn");
      expect(header).not.toContain("stale-hsid");
      expect(header).not.toContain("NID=");
    });

    it("supports JSON objects, Cookie header strings, and bare __Secure-1PSID tokens", () => {
      expect(
        normalizeGeminiCookieInput(
          JSON.stringify({ __Secure_1PSID: "a", cookies: { "__Secure-1PSID": "psid1", SAPISID: "sap1" } })
        )
      ).toBe("__Secure-1PSID=psid1; SAPISID=sap1");

      expect(
        normalizeGeminiCookieInput(
          "Cookie: __Secure-1PSID=first; Path=/; HttpOnly; Secure; SAPISID=sap2; __Secure-1PSID=second"
        )
      ).toBe("SAPISID=sap2; __Secure-1PSID=second");

      expect(normalizeGeminiCookieInput("raw_psid_token_value")).toBe(
        "__Secure-1PSID=raw_psid_token_value"
      );
      expect(extractGeminiPsid("SAPISID=1; __Secure-1PSID=my-psid")).toBe("my-psid");
    });

    it("recognizes regional Google domains and rejects non-Google domains", () => {
      expect(isGoogleCookieDomain(".google.com")).toBe(true);
      expect(isGoogleCookieDomain("gemini.google.com")).toBe(true);
      expect(isGoogleCookieDomain(".google.com.vn")).toBe(true);
      expect(isGoogleCookieDomain(".google.co.jp")).toBe(true);
      expect(isGoogleCookieDomain("accounts.google.com")).toBe(true);
      expect(isGoogleCookieDomain(".example.com")).toBe(false);
      expect(isGoogleCookieDomain("notgoogle.com")).toBe(false);

      expect(normalizeGeminiValidationCookie("SAPISID=only")).toBeNull();
      expect(normalizeGeminiValidationCookie('[{"broken":')).toBeNull();
      expect(normalizeGeminiValidationCookie("__Secure-1PSID=valid_sid; SAPISID=sap")).toBe(
        "__Secure-1PSID=valid_sid; SAPISID=sap"
      );

      // Regional .google.com.vn must not clobber SIDCC / *PSIDRTS already populated from .google.com
      const protectedMap = parseGeminiCookieMap([
        { name: "__Secure-1PSID", value: "psid_main", domain: ".google.com" },
        { name: "SIDCC", value: "sidcc_main", domain: ".google.com" },
        { name: "__Secure-1PSIDRTS", value: "rts1_main", domain: ".google.com" },
        { name: "__Secure-3PSIDRTS", value: "rts3_main", domain: ".google.com" },
        { name: "SIDCC", value: "sidcc_vn_bad", domain: ".google.com.vn" },
        { name: "__Secure-1PSIDRTS", value: "rts1_vn_bad", domain: ".google.com.vn" },
        { name: "__Secure-3PSIDRTS", value: "rts3_vn_bad", domain: ".google.com.vn" },
      ]);
      expect(protectedMap.get("SIDCC")).toBe("sidcc_main");
      expect(protectedMap.get("__Secure-1PSIDRTS")).toBe("rts1_main");
      expect(protectedMap.get("__Secure-3PSIDRTS")).toBe("rts3_main");
    });
  });

  describe("2. Web Login harvest() & Web Identity probe", () => {
    it("harvests cookies across .google.com and gemini.google.com while excluding regional .google.com.vn and sibling accounts.google.com", async () => {
      const config = getWebLoginConfig("gemini-web");
      expect(config.loginUrl).toBe("https://gemini.google.com/app");

      const fakeContext = {
        cookies: async () => [
          { name: "HSID", value: "old", domain: ".google.com" },
          { name: "__Secure-1PSID", value: "psid_123", domain: ".google.com" },
          { name: "HSID", value: "new_google", domain: ".google.com" },
          { name: "SAPISID", value: "sapisid_456", domain: ".google.com" },
          { name: "HSID", value: "vn_ignored", domain: ".google.com.vn" },
          { name: "OSID", value: "osid_app", domain: "gemini.google.com" },
          { name: "OSID", value: "osid_accounts_ignored", domain: "accounts.google.com" },
          { name: "OTHER", value: "skip", domain: ".other.com" },
        ],
        pages: () => [
          {
            url: () => "https://gemini.google.com/app",
            evaluate: async () => true,
          },
        ],
      };

      const result = await harvest(fakeContext, config);
      expect(result.ready).toBe(true);
      expect(result.cookieHeader).toBe(
        "__Secure-1PSID=psid_123; HSID=new_google; SAPISID=sapisid_456; OSID=osid_app"
      );
    });

    it("waits until SAPISID and /app pageCheck are ready before completing harvest", async () => {
      const config = getWebLoginConfig("gemini-web");
      const missingSapisidContext = {
        cookies: async () => [{ name: "__Secure-1PSID", value: "psid_123", domain: ".google.com" }],
        pages: () => [{ url: () => "https://gemini.google.com/app", evaluate: async () => true }],
      };
      expect((await harvest(missingSapisidContext, config)).ready).toBe(false);

      const stillOnAccountsPageContext = {
        cookies: async () => [
          { name: "__Secure-1PSID", value: "psid_123", domain: ".google.com" },
          { name: "__Secure-1PAPISID", value: "papisid_123", domain: ".google.com" },
        ],
        pages: () => [{ url: () => "https://accounts.google.com/ServiceLogin", evaluate: async () => true }],
      };
      expect((await harvest(stillOnAccountsPageContext, config)).ready).toBe(false);
    });

    it("probes gemini-web identity with browser navigation headers, extracting oPEP7c email even without SNlM0e", async () => {
      let capturedUrl = null;
      let capturedOptions = null;
      setGeminiWebFetchForTests(async (url, options) => {
        capturedUrl = url;
        capturedOptions = options;
        return new Response(
          buildAppPageHtml({
            email: "multi.account@gmail.com",
            snlm0e: null,
            serverToken: "CAMS_token",
          }),
          { status: 200 }
        );
      });

      const identity = await fetchWebIdentity(
        "gemini-web",
        "__Secure-1PSID=psid_abc; SAPISID=sapisid_xyz"
      );
      expect(identity).toEqual({
        ok: true,
        status: "valid",
        email: "multi.account@gmail.com",
      });
      expect(capturedUrl).toBe("https://gemini.google.com/app");
      expect(capturedOptions.headers["sec-fetch-mode"]).toBe("navigate");
      expect(capturedOptions.headers.cookie).toContain("__Secure-1PSID=psid_abc");
      expect(capturedOptions.maxHeaderSize).toBe(GEMINI_MAX_HEADER_SIZE);
    });

    it("rejects signed-out /app page lacking oPEP7c, PI9WOb, FdrFJe, and SNlM0e", async () => {
      setGeminiWebFetchForTests(async () => {
        return new Response(
          buildAppPageHtml({ email: null, serverToken: null, sid: null, snlm0e: null }),
          { status: 200 }
        );
      });

      const identity = await fetchWebIdentity("gemini-web", "__Secure-1PSID=expired_psid");
      expect(identity.ok).toBe(false);
      expect(identity.status).toBe("invalid");
    });
  });

  describe("3. Protobuf codec & payload builders", () => {
    it("places field 80 (mode) strictly between field 69 and field 81 (thinkingLevelId) in setup payload", () => {
      const payload = buildProcessSessionSetup({
        requestUuid: "11111111-2222-3333-4444-555555555555",
        mode: 8,
        thinkingLevelId: 4,
        language: "en",
      });

      const inner = pbWalk(payload, [1, 8, 5, 1]);
      expect(inner).not.toBeNull();
      expect(pbIntAt(inner, [69])).toBe(1);
      expect(pbIntAt(inner, [79])).toBeNull();
      expect(pbIntAt(inner, [80])).toBe(8);
      expect(pbIntAt(inner, [81])).toBe(4);
      expect(pbIntAt(inner, [97])).toBe(1);

      const fieldOrder = [...pbFields(inner)].map(([field]) => field);
      expect(fieldOrder.indexOf(69)).toBeLessThan(fieldOrder.indexOf(80));
      expect(fieldOrder.indexOf(80)).toBeLessThan(fieldOrder.indexOf(81));

      const header = pbWalk(payload, [1, 1]);
      expect(pbWalkText(header, [2])).toBe(GEMINI_CLIENT_ID);

      // When mode === null, field 80 is omitted while field 69 and field 81 remain intact
      const omittedModePayload = buildProcessSessionSetup({
        requestUuid: "11111111-2222-3333-4444-555555555555",
        mode: null,
        thinkingLevelId: 1,
        language: "en",
      });
      const omittedInner = pbWalk(omittedModePayload, [1, 8, 5, 1]);
      expect(pbIntAt(omittedInner, [69])).toBe(1);
      expect(pbIntAt(omittedInner, [80])).toBeNull();
      expect(pbIntAt(omittedInner, [81])).toBe(1);
    });

    it("encodes x-goog-ext-525001261-bin header with mode, thinkingLevelId (1/4/2), capacity f12/f13, f17 uuid, and f18 bl", () => {
      for (const [levelName, levelId] of [
        ["Low", 1],
        ["Medium", 4],
        ["High", 2],
      ]) {
        const hdrs = buildModelExtensionBinHeaders({
          clientModelId: "e6fa609c3fa255c0",
          language: "vi",
          capacity: 5,
          capacityField: 13,
          mode: 3,
          thinkingLevelId: levelId,
          requestUuid: "uuid-lvl-" + levelName.toLowerCase(),
          bl: "boq_gemini_test_bl",
        });
        expect(hdrs["x-goog-ext-73010989-bin"]).toBe(MODEL_HEADER_BIN_AUXILIARY["x-goog-ext-73010989-bin"]);
        expect(hdrs["x-goog-ext-73010990-bin"]).toBe(MODEL_HEADER_BIN_AUXILIARY["x-goog-ext-73010990-bin"]);

        const binBuf = Buffer.from(hdrs[MODEL_HEADER_BIN_KEY], "base64");
        expect(pbIntAt(binBuf, [1])).toBe(1);
        expect(pbWalkText(binBuf, [5])).toBe("e6fa609c3fa255c0");
        expect(pbWalkText(binBuf, [7])).toBe("vi");
        expect(pbIntAt(binBuf, [8])).toBe(0);
        expect(pbWalk(binBuf, [9])).toEqual(Buffer.alloc(0));
        expect(pbIntAt(binBuf, [12])).toBeNull();
        expect(pbIntAt(binBuf, [13])).toBe(5);
        expect(pbIntAt(binBuf, [15])).toBe(3);
        expect(pbIntAt(binBuf, [16])).toBe(levelId);
        expect(pbWalkText(binBuf, [17])).toBe(`UUID-LVL-${levelName.toUpperCase()}`);
        expect(pbWalkText(binBuf, [18, 1])).toBe("boq_gemini_test_bl");
      }

      // Omitting mode leaves out f15 while encoding f12=capacity & fallback thinking level
      const noModeB64 = buildModelExtensionBinHeader({
        clientModelId: "56fdd199312815e2",
        capacity: 1,
        capacityField: 12,
        mode: null,
        expandedThinking: true,
        requestUuid: "uuid-no-mode",
      });
      const noModeBuf = Buffer.from(noModeB64, "base64");
      expect(pbIntAt(noModeBuf, [12])).toBe(1);
      expect(pbIntAt(noModeBuf, [13])).toBeNull();
      expect(pbIntAt(noModeBuf, [15])).toBeNull();
      expect(pbIntAt(noModeBuf, [16])).toBe(2);
      expect(pbWalk(noModeBuf, [18])).toBeNull();
    });

    it("encodes setup & message payloads with conversation IDs and real Google attachment schema (AID=0 f1.f4 & AID=2 f9.f3.f3)", () => {
      const uploadItem = {
        url: "/contrib_service/ttl_1d/id_1",
        name: "photo.png",
        mimeType: "image/png",
        uuid: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        kind: 1,
      };

      const setupWithUpload = buildProcessSessionSetup({
        requestUuid: "11111111-2222-3333-4444-555555555555",
        mode: null,
        thinkingLevelId: 1,
        uploads: [uploadItem],
      });
      expect(pbWalkText(setupWithUpload, [1, 8, 5, 1, 1, 4, 1, 1])).toBe(
        "/contrib_service/ttl_1d/id_1"
      );
      expect(pbIntAt(setupWithUpload, [1, 8, 5, 1, 1, 4, 1, 2])).toBe(1);
      expect(pbWalkText(setupWithUpload, [1, 8, 5, 1, 1, 4, 1, 4])).toBe("image/png");
      expect(pbWalkText(setupWithUpload, [1, 8, 5, 1, 1, 4, 1, 5])).toBe(
        "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
      );
      expect(pbWalkText(setupWithUpload, [1, 8, 5, 1, 1, 4, 2])).toBe("photo.png");
      expect(pbWalk(setupWithUpload, [1, 8, 5, 1, 72])).toBeNull();

      // Round 11.1: AID=0 setup encodes conversation cid at inner.f72.f1 strictly between 69 and 80/81
      const setupWithConv = buildProcessSessionSetup({
        requestUuid: "11111111-2222-3333-4444-555555555555",
        mode: 8,
        thinkingLevelId: 4,
        conversation: { cid: "c_111", rid: "r_222", rcid: "rc_333" },
      });
      expect(pbWalkText(setupWithConv, [1, 8, 5, 1, 72, 1])).toBe("c_111");
      const convInnerFields = [...pbFields(pbWalk(setupWithConv, [1, 8, 5, 1]))].map(([f]) => f);
      expect(convInnerFields.indexOf(69)).toBeLessThan(convInnerFields.indexOf(72));
      expect(convInnerFields.indexOf(72)).toBeLessThan(convInnerFields.indexOf(80));
      expect(convInnerFields.indexOf(80)).toBeLessThan(convInnerFields.indexOf(81));

      const withConv = buildProcessSessionMessage({
        prompt: "What is in this image?",
        conversation: { cid: "c_111", rid: "r_222", rcid: "rc_333" },
        uploads: [uploadItem, ["/contrib_service/ttl_1d/doc_2", "spec.pdf"]],
      });

      const body = pbWalk(withConv, [2]);
      const ids = pbWalk(body, [2]);
      expect(pbWalkText(ids, [1])).toBe("c_111");
      expect(pbWalkText(ids, [2])).toBe("r_222");
      expect(pbWalkText(ids, [3])).toBe("rc_333");
      expect(pbWalkText(body, [9, 1])).toBe("What is in this image?");
      expect(pbWalkText(body, [9, 3, 3, 1, 1])).toBe("/contrib_service/ttl_1d/id_1");
      expect(pbIntAt(body, [9, 3, 3, 1, 2])).toBe(1);
      expect(pbWalkText(body, [9, 3, 3, 1, 4])).toBe("image/png");
      expect(pbWalkText(body, [9, 3, 3, 2])).toBe("photo.png");
      // Deprecated field 12 must not be emitted
      expect(pbWalk(body, [12])).toBeNull();

      const withoutConv = buildProcessSessionMessage({ prompt: "Hello" });
      const bodyNoConv = pbWalk(withoutConv, [2]);
      expect(pbWalk(bodyNoConv, [2])).toBeNull();
      expect(pbWalkText(bodyNoConv, [9, 1])).toBe("Hello");
    });

    it("reads frame text, conversation IDs, answered model, and completion flag", () => {
      const b64 = buildReplyFrameBase64({
        text: "Hello world",
        cid: "c_abc",
        rid: "r_def",
        rcid: "rc_ghi",
        answeredModelId: "cf41b0e0dd7d53e5",
        answeredModelName: "4 Hydrogen",
        complete: true,
      });
      const buf = Buffer.from(b64, "base64");

      expect(pbWalkText(buf, FRAME_TEXT_PATH)).toBe("Hello world");
      expect(pbWalkText(buf, FRAME_CID_PATH)).toBe("c_abc");
      expect(pbWalkText(buf, FRAME_RID_PATH)).toBe("r_def");
      expect(pbWalkText(buf, FRAME_RCID_PATH)).toBe("rc_ghi");
      expect(pbWalkText(buf, FRAME_ANSWERED_MODEL_ID_PATH)).toBe("cf41b0e0dd7d53e5");
      expect(pbWalkText(buf, FRAME_ANSWERED_MODEL_NAME_PATH)).toBe("4 Hydrogen");
      expect(pbIntAt(buf, FRAME_COMPLETE_PATH)).toBe(1);
    });
  });

  describe("4. Protocol, Model Discovery (otAQ7b), Thinking Levels & Registry", () => {
    it("parses UTF-16 length-prefixed frames with surrogate pair emojis", () => {
      const raw = JSON.stringify([["wrb.fr", "rpc", "emoji: 😀"]]);
      const payload = `\n${raw}\n`;
      const [frames, remaining] = parseGoogleFrames(`${payload.length}${payload}`);
      expect(frames[0][0]).toBe("wrb.fr");
      expect(remaining).toBe("");
    });

    it("parses otAQ7b account models and thinking levels for available and Auto-only accounts", () => {
      const responseText = buildOtAQ7bResponse(ACCOUNT_STATUS_AVAILABLE);
      const levels = parseAccountThinkingLevels(responseText);
      expect(levels[9].menu_title).toBe("Thinking level");
      expect(levels[9].levels.map((l) => [l.id, l.label])).toEqual([
        [1, "Low"],
        [4, "Medium"],
        [2, "High"],
      ]);

      const { status, models } = parseAccountModels(responseText);
      expect(status).toBe(ACCOUNT_STATUS_AVAILABLE);
      expect(models.fbb127bbb056c959.available).toBe(true);

      const headers = getModelHeaders("gemini-4-hydrogen", models);
      expect(JSON.parse(headers[MODEL_HEADER_KEY])[4]).toBe("fbb127bbb056c959");
      const neonHeaders = getModelHeaders("gemini-4-neon-high", models);
      expect(JSON.parse(neonHeaders[MODEL_HEADER_KEY])[4]).toBe("5bf011840784117a");
    });

    it("maps thinking levels, suffixes, and model aliases accurately", () => {
      expect(splitPublicModel("gemini-4-carbon-high")).toEqual(["carbon", "high"]);
      expect(splitPublicModel("gemini-4-neon")).toEqual(["neon", null]);
      expect(resolveThinkingLevelId("gemini-4-carbon", "low")).toBe(1);
      expect(resolveThinkingLevelId("gemini-4-carbon", "medium")).toBe(4);
      expect(resolveThinkingLevelId("gemini-4-carbon", "high")).toBe(2);
      expect(resolveThinkingLevelId("gemini-4-carbon", "xhigh")).toBe(2);
      expect(resolveThinkingLevelId("gemini-4-carbon-medium", null)).toBe(4);
      expect(resolveThinkingLevelId("gemini-3.8-flash", "impossible")).toBeNull();

      expect(resolveLegacyModel("gemini-2.5-flash").model).toBe("gemini-3.8-flash");
      expect(resolveLegacyModel("gemini-3.1-flash-lite").model).toBe("gemini-3.5-flash-lite");
      expect(resolveLegacyModel("gemini-2.5-pro").model).toBe("gemini-3.1-pro");
      expect(getModelMode("gemini-4-hydrogen")).toBe(1);
      expect(getModelMode("gemini-4-neon")).toBe(3);
      expect(getModelMode("gemini-4-carbon")).toBe(8);
      expect(getModelMode("gemini-3.5-flash-lite")).toBe(6);
    });

    it("blocks -pro models on free Auto-only accounts (status 1016) while allowing flash and gemini-4-*", () => {
      const { models } = parseAccountModels(buildOtAQ7bResponse(ACCOUNT_STATUS_AUTO_ONLY));
      expect(() =>
        validateModelAccess("gemini-3.8-pro", {
          accountStatus: ACCOUNT_STATUS_AUTO_ONLY,
          accountModels: models,
        })
      ).toThrow(/Auto-only/);

      expect(() =>
        validateModelAccess("gemini-3.8-flash", {
          accountStatus: ACCOUNT_STATUS_AUTO_ONLY,
          accountModels: models,
        })
      ).not.toThrow();
    });

    it("exposes llm+image serviceKinds and accurate thinking levels in 9router registry", () => {
      expect(geminiWebRegistry.serviceKinds).toEqual(["llm", "image"]);
      expect(geminiWebRegistry.passthroughModels).toBe(true);
      expect(getThinkingLevels("gemini-web", "gemini-4-hydrogen")).toEqual(["low", "medium", "high"]);
      expect(getThinkingLevels("gemini-web", "gemini-4-hydrogen-high")).toEqual(["high"]);
      expect(getThinkingLevels("gemini-web", "gemini-4-neon-medium")).toEqual(["medium"]);
      expect(getThinkingLevels("gemini-web", "gemini-3.8-flash")).toEqual(["low", "medium", "high"]);
      expect(getCapabilitiesForModel("gemini-web", "gemini-4-neon").vision).toBe(true);
      expect(getCapabilitiesForModel("gemini-web", "gemini-4-neon").reasoning).toBe(true);
    });

    it("computes deterministic SAPISIDHASH authorization header", () => {
      const cookies = new Map([["SAPISID", "test_sapisid_value"]]);
      const header = makeSapisidHash(cookies, 1700000000);
      expect(header).toMatch(/^SAPISIDHASH 1700000000_[0-9a-f]{40}$/);
    });

    it("separates <ctrl94>thought...<ctrl95> into reasoning and clean answer content", () => {
      const raw =
        "<ctrl94>thought\nFirst step of thinking\nSecond step<ctrl95>Final answer [Imagen of cat]<!-- end list -->";
      const split = splitGeminiThoughtAndAnswer(raw);
      expect(split.reasoning).toBe("First step of thinking\nSecond step");
      expect(split.content).toBe("Final answer ");
      expect(split.inThought).toBe(false);
    });
  });

  describe("5. GeminiWebExecutor WebChannel Streaming, Soft-Error Retry, 1095 Rate Limit, Vision & Tools", () => {
    const VALID_COOKIE = "__Secure-1PSID=psid_acc1; SAPISID=sapisid_acc1; __Secure-1PSIDTS=sidts_acc1";

    it("streams snapshot diffs without duplicating text, separates reasoning_content, and uses isolated dispatcher for long-poll GET", async () => {
      const calls = [];
      setGeminiWebFetchForTests(async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith("/app")) {
          return new Response(buildAppPageHtml(), { status: 200 });
        }
        if (url.includes("rpcids=otAQ7b")) {
          return new Response(buildOtAQ7bResponse(), { status: 200 });
        }
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_chan_1"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_1" },
          });
        }
        if (url.includes("RID=rpc") && options.method === "GET") {
          const f1 = buildReplyFrameBase64({
            text: "<ctrl94>thought\nThinking part 1",
          });
          const f2 = buildReplyFrameBase64({
            text: "<ctrl94>thought\nThinking part 1 & 2<ctrl95>Hello",
          });
          const f3 = buildReplyFrameBase64({
            text: "<ctrl94>thought\nThinking part 1 & 2<ctrl95>Hello world!",
            cid: "c_100",
            rid: "r_200",
            rcid: "rc_300",
            complete: true,
          });
          return new Response(wrapWireFrames([f1, f2, f3]), { status: 200 });
        }
        if (url.includes("AID=0") || url.includes("AID=2")) {
          return new Response("8\n[1,2,7]", { status: 200 });
        }
        return new Response("ok", { status: 200 });
      });

      const executor = new GeminiWebExecutor();
      const result = await executor.execute({
        model: "gemini-4-hydrogen-high",
        body: {
          messages: [{ role: "user", content: "Say Hello world!" }],
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: true,
        credentials: { connectionId: "conn-1", apiKey: VALID_COOKIE },
        providerSessionId: "sess-stream-1",
      });

      expect(result.response.status).toBe(200);
      // Verify masked headers/url for security
      expect(result.headers.Cookie).toBe("[REDACTED]");
      expect(result.url).not.toContain("SAPISIDHASH");

      // Verify long-poll GET used isolated: true while POSTs used isolated: false
      const pollCall = calls.find((c) => c.url.includes("RID=rpc"));
      const postCalls = calls.filter(
        (c) => c.options.method === "POST" && (c.url.includes("AID=0") || c.url.includes("AID=2"))
      );
      expect(pollCall.options.isolated).toBe(true);
      expect(postCalls.length).toBe(2);
      expect(postCalls.every((c) => c.options.isolated === false)).toBe(true);

      const sseText = await result.response.text();
      const dataLines = sseText
        .split("\n")
        .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
        .map((line) => JSON.parse(line.slice(6)));

      const combinedReasoning = dataLines
        .map((chunk) => chunk.choices?.[0]?.delta?.reasoning_content || "")
        .join("");
      const combinedContent = dataLines
        .map((chunk) => chunk.choices?.[0]?.delta?.content || "")
        .join("");

      expect(combinedReasoning).toBe("Thinking part 1 & 2");
      expect(combinedContent).toBe("Hello world!");

      // Verify session continuity state was saved and pinned to conn-1
      expect(getPinnedConnectionId("sess-stream-1")).toBe("conn-1");
      expect(getConversationState("sess-stream-1", "conn-1", "gemini-4-hydrogen-high")).toMatchObject({
        cid: "c_100",
        rid: "r_200",
        rcid: "rc_300",
      });
    });

    it("buffers soft-error apology on attempt 1 and retries cleanly without leaking apology or discarded IDs", async () => {
      let pollCount = 0;
      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildOtAQ7bResponse(), { status: 200 });
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_chan"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess" },
          });
        }
        if (url.includes("RID=rpc")) {
          pollCount += 1;
          if (pollCount === 1) {
            const badFrame = buildReplyFrameBase64({
              text: "Sorry, something went wrong. Please try again.",
              cid: "c_discarded",
              rid: "r_discarded",
              rcid: "rc_discarded",
              complete: true,
            });
            return new Response(wrapWireFrames([badFrame]), { status: 200 });
          }
          const goodFrame = buildReplyFrameBase64({
            text: "Recovered real answer!",
            cid: "c_kept",
            rid: "r_kept",
            rcid: "rc_kept",
            complete: true,
          });
          return new Response(wrapWireFrames([goodFrame]), { status: 200 });
        }
        return new Response("8\n[1,2,7]", { status: 200 });
      });

      const executor = new GeminiWebExecutor();
      const result = await executor.execute({
        model: "gemini-4-neon",
        body: {
          messages: [{ role: "user", content: "Ping" }],
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-soft", apiKey: VALID_COOKIE },
        providerSessionId: "sess-soft-1",
      });

      expect(pollCount).toBe(2);
      expect(result.response.status).toBe(200);
      const json = await result.response.json();
      expect(json.choices[0].message.content).toBe("Recovered real answer!");
      expect(getConversationState("sess-soft-1", "conn-soft", "gemini-4-neon")?.cid).toBe("c_kept");
    });

    it("returns HTTP 429 with Retry-After: 90 on BardErrorInfo 1095 burst limit", async () => {
      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildOtAQ7bResponse(), { status: 200 });
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_chan"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess" },
          });
        }
        if (url.includes("RID=rpc")) {
          const errPayload = JSON.stringify([
            [
              "wrb.fr",
              null,
              null,
              null,
              null,
              [8, null, [["type.googleapis.com/assistant.boq.bard.application.BardErrorInfo", [1095]]]],
            ],
          ]);
          return new Response(errPayload, { status: 200 });
        }
        return new Response("8\n[1,2,7]", { status: 200 });
      });

      const executor = new GeminiWebExecutor();
      const result = await executor.execute({
        model: "gemini-3.8-flash",
        body: {
          messages: [{ role: "user", content: "Hello" }],
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: true,
        credentials: { connectionId: "conn-rate", apiKey: VALID_COOKIE },
      });

      expect(result.response.status).toBe(429);
      expect(result.response.headers.get("Retry-After")).toBe("90");
      const errBody = await result.response.json();
      expect(errBody.error.message).toContain("burst limit");
    });

    it("refreshes /app metadata and retries once on ChannelAuthError (401 CREDENTIALS_MISSING)", async () => {
      let createAttempts = 0;
      let appFetches = 0;
      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) {
          appFetches += 1;
          return new Response(buildAppPageHtml({ serverToken: `CAMS_token_${appFetches}` }), {
            status: 200,
          });
        }
        if (url.includes("rpcids=otAQ7b")) return new Response(buildOtAQ7bResponse(), { status: 200 });
        if (url.includes("processSession") && options.body === "count=0") {
          createAttempts += 1;
          if (createAttempts === 1) {
            return new Response("CREDENTIALS_MISSING", { status: 401 });
          }
          return new Response('18\n[[0,["c","sid_chan"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess" },
          });
        }
        if (url.includes("RID=rpc")) {
          const frame = buildReplyFrameBase64({ text: "Auth recovered", complete: true });
          return new Response(wrapWireFrames([frame]), { status: 200 });
        }
        return new Response("8\n[1,2,7]", { status: 200 });
      });

      const executor = new GeminiWebExecutor();
      const result = await executor.execute({
        model: "gemini-4-carbon",
        body: {
          messages: [{ role: "user", content: "Hi" }],
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-auth-retry", apiKey: VALID_COOKIE },
      });

      expect(createAttempts).toBe(2);
      expect(appFetches).toBe(2);
      expect(result.response.status).toBe(200);
      const body = await result.response.json();
      expect(body.choices[0].message.content).toBe("Auth recovered");
    });

    it("uploads vision images via content-push.googleapis.com and emulates tool calls (<tool>{...}</tool>)", async () => {
      const uploadedUrls = [];
      let capturedAid0Body = null;
      let capturedAid2Body = null;

      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildOtAQ7bResponse(), { status: 200 });
        if (url.includes("content-push.googleapis.com/upload")) {
          uploadedUrls.push({ url, method: options.method, command: options.headers?.["x-goog-upload-command"] });
          if (options.method === "OPTIONS") return new Response("", { status: 200 });
          if (options.headers?.["x-goog-upload-command"] === "start") {
            return new Response("", {
              status: 200,
              headers: { "X-Goog-Upload-Url": "https://content-push.googleapis.com/upload/session_123" },
            });
          }
          return new Response("uploaded_image_identifier_999", { status: 200 });
        }
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_chan"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess" },
          });
        }
        if (url.includes("AID=0") && options.method === "POST") {
          capturedAid0Body = options.body;
          return new Response("8\n[1,1,7]", { status: 200 });
        }
        if (url.includes("AID=2") && options.method === "POST") {
          capturedAid2Body = options.body;
          return new Response("8\n[1,2,7]", { status: 200 });
        }
        if (url.includes("RID=rpc")) {
          const toolReply = '<tool>{"name": "get_weather", "arguments": {"city": "Hanoi"}}</tool>';
          const frame = buildReplyFrameBase64({ text: toolReply, complete: true });
          return new Response(wrapWireFrames([frame]), { status: 200 });
        }
        return new Response("8\n[1,2,7]", { status: 200 });
      });

      const executor = new GeminiWebExecutor();
      const result = await executor.execute({
        model: "gemini-4-hydrogen",
        body: {
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Check the image and call weather tool" },
                {
                  type: "image_url",
                  image_url: {
                    url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                  },
                },
              ],
            },
          ],
          tools: [
            {
              type: "function",
              function: {
                name: "get_weather",
                description: "Get weather by city",
                parameters: { type: "object", properties: { city: { type: "string" } } },
              },
            },
          ],
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-vision-tools", apiKey: VALID_COOKIE },
      });

      expect(uploadedUrls.length).toBe(4);
      expect(capturedAid0Body).toBeTruthy();
      expect(capturedAid2Body).toBeTruthy();
      const aid0Pb = Buffer.from(new URLSearchParams(capturedAid0Body).get("req0___data__"), "base64");
      const aid2Pb = Buffer.from(new URLSearchParams(capturedAid2Body).get("req0___data__"), "base64");
      expect(pbWalkText(aid0Pb, [1, 8, 5, 1, 1, 4, 1, 1])).toBe("uploaded_image_identifier_999");
      expect(pbWalkText(aid2Pb, [2, 9, 3, 3, 1, 1])).toBe("uploaded_image_identifier_999");
      expect(pbWalkText(aid2Pb, [2, 9, 3, 3, 1, 4])).toBe("image/png");
      expect(pbIntAt(aid2Pb, [2, 9, 3, 3, 1, 2])).toBe(1);
      // Same attachment UUID in AID=0 and AID=2
      expect(pbWalkText(aid0Pb, [1, 8, 5, 1, 1, 4, 1, 5])).toBe(
        pbWalkText(aid2Pb, [2, 9, 3, 3, 1, 5])
      );

      expect(result.response.status).toBe(200);
      const completion = await result.response.json();
      expect(completion.choices[0].finish_reason).toBe("tool_calls");
      expect(completion.choices[0].message.tool_calls[0].function).toEqual({
        name: "get_weather",
        arguments: '{"city":"Hanoi"}',
      });
    });
  });

  describe("6. Multi-Account Isolation, Cookie Rotation & Session Store Affinity", () => {
    it("isolates account state and rotates __Secure-1PSIDTS per connectionId", async () => {
      const state1 = getOrCreateAccountState(
        "conn-A",
        "__Secure-1PSID=psid_A; SAPISID=sap_A; __Secure-1PSIDTS=old_ts_A"
      );
      const state2 = getOrCreateAccountState(
        "conn-B",
        "__Secure-1PSID=psid_B; SAPISID=sap_B; __Secure-1PSIDTS=old_ts_B"
      );

      expect(state1).not.toBe(state2);
      expect(state1.cookieMap.get("__Secure-1PSID")).toBe("psid_A");
      expect(state2.cookieMap.get("__Secure-1PSID")).toBe("psid_B");

      setGeminiWebFetchForTests(async () => {
        return new Response("[]", {
          status: 200,
          headers: { "set-cookie": "__Secure-1PSIDTS=rotated_ts_A; Path=/; Secure; HttpOnly" },
        });
      });

      let persistedHeader = null;
      const newTs = await rotateAccountCookies(state1, {
        force: true,
        onCookieRotated: (updated) => {
          persistedHeader = updated;
        },
      });

      expect(newTs).toBe("rotated_ts_A");
      expect(state1.cookieMap.get("__Secure-1PSIDTS")).toBe("rotated_ts_A");
      expect(state2.cookieMap.get("__Secure-1PSIDTS")).toBe("old_ts_B");
      expect(persistedHeader).toContain("__Secure-1PSIDTS=rotated_ts_A");
    });

    it("rotates SIDCC, __Secure-1PSIDCC, and __Secure-3PSIDCC even when RotateCookies omits __Secure-1PSIDTS", async () => {
      const state = getOrCreateAccountState(
        "conn-sidcc",
        "__Secure-1PSID=psid_s; SAPISID=sap_s; SIDCC=old_sidcc; __Secure-1PSIDCC=old_1pcc"
      );

      setGeminiWebFetchForTests(async () => {
        const headers = new Headers();
        headers.append("set-cookie", "SIDCC=new_sidcc; expires=Fri, 01-Jan-2027 00:00:00 GMT; path=/");
        headers.append("set-cookie", "__Secure-1PSIDCC=new_1pcc; path=/; Secure");
        headers.append("set-cookie", "__Secure-3PSIDCC=new_3pcc; path=/; Secure");
        return new Response("[]", { status: 200, headers });
      });

      let persisted = "";
      const result = await rotateAccountCookies(state, {
        force: true,
        onCookieRotated: (updated) => {
          persisted = updated;
        },
      });

      expect(result).toBe("new_1pcc");
      expect(state.cookieMap.get("SIDCC")).toBe("new_sidcc");
      expect(state.cookieMap.get("__Secure-1PSIDCC")).toBe("new_1pcc");
      expect(state.cookieMap.get("__Secure-3PSIDCC")).toBe("new_3pcc");
      expect(persisted).toContain("SIDCC=new_sidcc");
      expect(persisted).toContain("__Secure-1PSIDCC=new_1pcc");
      expect(persisted).toContain("__Secure-3PSIDCC=new_3pcc");
    });

    it("auto-recovers ACCOUNT_STATUS_AUTO_ONLY (1016) via forced RotateCookies without touching Playwright, falling back to profile only if still 1016", async () => {
      let otCalls = 0;
      let rotateCalls = 0;
      let profileCalls = 0;

      const buildStatusResponse = (status) => {
        const body = new Array(25).fill(null);
        body[14] = status;
        body[15] =
          status === ACCOUNT_STATUS_AVAILABLE
            ? [["e6fa609c3fa255c0", "4 Neon", "Complex problems", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 3, "4 Neon"]]
            : [["8c46e95b1a07cecc", "Auto", "Auto", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 6, "Auto"]];
        return JSON.stringify([["wrb.fr", "otAQ7b", JSON.stringify(body)]]);
      };

      setGeminiWebFetchForTests(async (url) => {
        if (url.includes("RotateCookies")) {
          rotateCalls += 1;
          return new Response("[]", {
            status: 200,
            headers: { "set-cookie": "__Secure-1PSIDCC=fresh_1pcc; Path=/; Secure" },
          });
        }
        if (url.includes("rpcids=otAQ7b")) {
          otCalls += 1;
          return new Response(
            buildStatusResponse(otCalls === 1 ? ACCOUNT_STATUS_AUTO_ONLY : ACCOUNT_STATUS_AVAILABLE),
            { status: 200 }
          );
        }
        if (url.includes("/app")) {
          return new Response(buildAppPageHtml(), { status: 200 });
        }
        return new Response("ok", { status: 200 });
      });

      const state1 = await ensureAccountReady({
        connectionId: "conn-1016-http",
        cookieStr: "__Secure-1PSID=psid_1016; SAPISID=sap_1016; __Secure-1PSIDCC=stale_1pcc",
        onProfileCookieRefresh: async () => {
          profileCalls += 1;
          return null;
        },
      });

      expect(rotateCalls).toBe(1);
      expect(otCalls).toBe(2);
      expect(profileCalls).toBe(0);
      expect(state1.accountStatus).toBe(ACCOUNT_STATUS_AVAILABLE);
      expect(state1.cookieMap.get("__Secure-1PSIDCC")).toBe("fresh_1pcc");

      // Persistent 1016 triggers onProfileCookieRefresh once if still 1016 after RotateCookies
      otCalls = 0;
      rotateCalls = 0;
      profileCalls = 0;
      setGeminiWebFetchForTests(async (url) => {
        if (url.includes("RotateCookies")) {
          rotateCalls += 1;
          return new Response("[]", {
            status: 200,
            headers: { "set-cookie": "SIDCC=rot_sidcc; Path=/; Secure" },
          });
        }
        if (url.includes("rpcids=otAQ7b")) {
          otCalls += 1;
          return new Response(
            buildStatusResponse(otCalls <= 2 ? ACCOUNT_STATUS_AUTO_ONLY : ACCOUNT_STATUS_AVAILABLE),
            { status: 200 }
          );
        }
        if (url.includes("/app")) {
          return new Response(buildAppPageHtml(), { status: 200 });
        }
        return new Response("ok", { status: 200 });
      });

      const state2 = await ensureAccountReady({
        connectionId: "conn-1016-profile",
        cookieStr: "__Secure-1PSID=psid_1016_b; SAPISID=sap_1016_b",
        onProfileCookieRefresh: async () => {
          profileCalls += 1;
          return "__Secure-1PSID=psid_1016_b; SAPISID=sap_1016_b; __Secure-1PSIDTS=from_profile";
        },
      });
      expect(rotateCalls).toBe(1);
      expect(profileCalls).toBe(1);
      expect(otCalls).toBe(3);
      expect(state2.accountStatus).toBe(ACCOUNT_STATUS_AVAILABLE);
    });

    it("fails over fast via firstResponseTimeoutMs before any frame, while keeping full streamTimeoutMs after thought arrives", async () => {
      const state = getOrCreateAccountState(
        "conn-fast-timeout",
        "__Secure-1PSID=psid_ft; SAPISID=sap_ft; __Secure-1PSIDTS=ts_ft"
      );
      state.serverToken = "CAMS_ft";
      state.apiKey = "AIza_ft";
      state.snlm0e = "sn_ft";

      // Case 1: Google stalls after AID=2 with no thought/text -> throws 504 at firstResponseTimeoutMs (~40ms)
      setGeminiWebFetchForTests(async (url, options = {}) => {
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_ft"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_ft" },
          });
        }
        if (url.includes("RID=rpc")) {
          const stalledStream = new ReadableStream({
            start(controller) {
              options.signal?.addEventListener("abort", () => {
                try { controller.close(); } catch { /* ignore */ }
              });
            },
          });
          return new Response(stalledStream, { status: 200 });
        }
        if (url.includes("AID=0")) return new Response("8\n[1,1,7]", { status: 200 });
        if (url.includes("AID=2")) return new Response("8\n[1,2,7]", { status: 200 });
        return new Response("ok", { status: 200 });
      });

      const drainSlow = async () => {
        for await (const ev of runProcessSessionTurn({
          state,
          prompt: "stalled",
          model: "gemini-4-neon",
          firstResponseTimeoutMs: 40,
          streamTimeoutMs: 5000,
          handshakeDelayMs: 0,
          turnSettleMs: 0,
        })) {
          void ev;
        }
      };
      await expect(drainSlow()).rejects.toMatchObject({ status: 504 });

      // Case 2: Thought arrives before firstResponseTimeoutMs (40ms), then pauses 80ms (> 40ms) before final answer -> succeeds under streamTimeoutMs!
      setGeminiWebFetchForTests(async (url, options = {}) => {
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_ft2"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_ft2" },
          });
        }
        if (url.includes("RID=rpc")) {
          const encoder = new TextEncoder();
          const fThought = wrapWireFrames([buildReplyFrameBase64({ thought: "Thinking step 1" })]);
          const fAnswer = wrapWireFrames([
            buildReplyFrameBase64({ text: "Final answer after deep thinking", complete: true }),
          ]);
          const stream = new ReadableStream({
            async start(controller) {
              controller.enqueue(encoder.encode(fThought));
              await new Promise((resolve) => setTimeout(resolve, 80));
              controller.enqueue(encoder.encode(fAnswer));
              controller.close();
            },
          });
          return new Response(stream, { status: 200 });
        }
        if (url.includes("AID=0")) return new Response("8\n[1,1,7]", { status: 200 });
        if (url.includes("AID=2")) return new Response("8\n[1,2,7]", { status: 200 });
        return new Response("ok", { status: 200 });
      });

      const events = [];
      for await (const ev of runProcessSessionTurn({
        state,
        prompt: "deep think",
        model: "gemini-4-neon",
        firstResponseTimeoutMs: 40,
        streamTimeoutMs: 5000,
        handshakeDelayMs: 0,
        turnSettleMs: 0,
      })) {
        events.push(ev);
      }
      expect(events.some((e) => e.type === "thought")).toBe(true);
      expect(events.some((e) => e.type === "snapshot" && e.snapshot === "Final answer after deep thinking")).toBe(true);
    });

    it("pins connectionId per sessionId, keeps conversation IDs on matching account+model, and resets on account fallback or model change", () => {
      saveConversationState("session-xyz", {
        connectionId: "conn-1",
        cid: "c_1",
        rid: "r_1",
        rcid: "rc_1",
        model: "gemini-4-carbon-low",
        turnIndex: 1,
      });

      expect(getPinnedConnectionId("session-xyz")).toBe("conn-1");

      // Same account + same model family (carbon-low -> carbon-high shares gemini-4-carbon family)
      const sameAccount = getConversationState("session-xyz", "conn-1", "gemini-4-carbon-high");
      expect(sameAccount).toMatchObject({
        cid: "c_1",
        rid: "r_1",
        rcid: "rc_1",
        turnIndex: 1,
      });

      // Fallback to another Google account (conn-2) -> must NOT send conn-1's conversation IDs
      expect(getConversationState("session-xyz", "conn-2", "gemini-4-carbon-high")).toBeNull();

      // Switching model family on the same account (carbon -> neon) -> must start fresh conversation ID
      expect(getConversationState("session-xyz", "conn-1", "gemini-4-neon")).toBeNull();
    });
  });

  describe("7. Round 2 Review Fixes (SSRF, 1095 Cooldown, Tool Follow-up Order, Multi-Format Session Key, Poll Connect)", () => {
    const VALID_COOKIE = "__Secure-1PSID=psid_acc1; SAPISID=sapisid_acc1; __Secure-1PSIDTS=sidts_acc1";

    it("rejects SSRF private/metadata image URLs and untrusted X-Goog-Upload-Url hosts", async () => {
      await expect(
        uploadGeminiImages([{ url: "http://127.0.0.1:8080/internal.png" }], {
          cookieHeader: VALID_COOKIE,
        })
      ).rejects.toThrow(/Rejected or invalid remote image URL/);

      await expect(
        uploadGeminiImages([{ url: "http://169.254.169.254/latest/meta-data/" }], {
          cookieHeader: VALID_COOKIE,
        })
      ).rejects.toThrow(/Rejected or invalid remote image URL/);

      expect(isTrustedGoogleUploadUrl("https://content-push.googleapis.com/upload/session_1")).toBe(true);
      expect(isTrustedGoogleUploadUrl("http://content-push.googleapis.com/upload/session_1")).toBe(false);
      expect(isTrustedGoogleUploadUrl("https://evil.example.com/upload/session_1")).toBe(false);

      setGeminiWebFetchForTests(async (_url, options) => {
        if (options.method === "OPTIONS") return new Response("", { status: 200 });
        if (options.headers?.["x-goog-upload-command"] === "start") {
          return new Response("", {
            status: 200,
            headers: { "X-Goog-Upload-Url": "https://attacker.example.com/steal-cookie" },
          });
        }
        return new Response("ok", { status: 200 });
      });

      await expect(
        uploadGeminiImages(
          [
            {
              url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            },
          ],
          { cookieHeader: VALID_COOKIE }
        )
      ).rejects.toThrow(/Untrusted Gemini upload URL host/);
    });

    it("converts Retry-After: 90 on BardErrorInfo 1095 into ~90s resetsAtMs via executor.parseError()", async () => {
      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildOtAQ7bResponse(), { status: 200 });
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_chan"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess" },
          });
        }
        if (url.includes("RID=rpc")) {
          const errPayload = JSON.stringify([
            [
              "wrb.fr",
              null,
              null,
              null,
              null,
              [8, null, [["type.googleapis.com/assistant.boq.bard.application.BardErrorInfo", [1095]]]],
            ],
          ]);
          return new Response(errPayload, { status: 200 });
        }
        return new Response("8\n[1,2,7]", { status: 200 });
      });

      const executor = new GeminiWebExecutor();
      const before = Date.now();
      const result = await executor.execute({
        model: "gemini-3.8-flash",
        body: {
          messages: [{ role: "user", content: "Hello" }],
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: true,
        credentials: { connectionId: "conn-1095-cooldown", apiKey: VALID_COOKIE },
      });

      const parsed = await parseUpstreamError(result.response, executor);
      expect(parsed.statusCode).toBe(429);
      expect(parsed.message).toContain("burst limit");
      expect(parsed.resetsAtMs).toBeGreaterThanOrEqual(before + 89_000);
      expect(parsed.resetsAtMs).toBeLessThanOrEqual(Date.now() + 91_000);
    });

    it("preserves chronological order in buildGeminiToolPrompt when last turn is role: 'tool'", () => {
      const prompt = buildGeminiToolPrompt([
        { role: "user", content: "Read package.json and tell me the version\n\n[Client protocol reminder: ...]" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "read_file", arguments: '{"path":"package.json"}' },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_1",
          content: '{"name":"9router-app","version":"0.5.123"}',
        },
        { role: "system", content: "Tool contract instructions" },
      ]);

      const userPos = prompt.indexOf("User: Read package.json");
      const assistantPos = prompt.indexOf("Assistant requested tool [call_1]: read_file");
      const toolResultPos = prompt.indexOf("Tool result [call_1]:");
      const continuePos = prompt.indexOf("Continue the task using the tool results above.");

      expect(userPos).toBeGreaterThan(-1);
      expect(assistantPos).toBeGreaterThan(userPos);
      expect(toolResultPos).toBeGreaterThan(assistantPos);
      expect(continuePos).toBeGreaterThan(toolResultPos);
      expect(prompt).not.toContain("Current user message:");
    });

    it("computes identical deriveFirstTurnSessionKey across Claude, OpenAI (with Caveman + Tool reminder), Responses, and Gemini formats", () => {
      const claudeRaw = {
        system: [{ type: "text", text: "You are Claude Code" }],
        messages: [{ role: "user", content: [{ type: "text", text: "Explain QUIC in two sentences." }] }],
      };
      const openaiTranslated = {
        messages: [
          { role: "system", content: "Caveman mode: terse responses" },
          {
            role: "user",
            content:
              "Explain QUIC in two sentences.\n\n[Client protocol reminder: the client-tool contract in the system instructions is active.]",
          },
          { role: "system", content: "Available tools: ..." },
        ],
      };
      const responsesBody = {
        input: [
          {
            role: "user",
            content: [{ type: "input_text", text: "Explain QUIC in two sentences." }],
          },
        ],
      };
      const geminiBody = {
        contents: [
          {
            role: "user",
            parts: [{ text: "Explain QUIC in two sentences." }],
          },
        ],
      };

      const keyClaude = deriveFirstTurnSessionKey(claudeRaw);
      const keyOpenAI = deriveFirstTurnSessionKey(openaiTranslated);
      const keyResponses = deriveFirstTurnSessionKey(responsesBody);
      const keyGemini = deriveFirstTurnSessionKey(geminiBody);

      expect(keyClaude).toMatch(/^gweb-turn1:[0-9a-f]{20}$/);
      expect(keyOpenAI).toBe(keyClaude);
      expect(keyResponses).toBe(keyClaude);
      expect(keyGemini).toBe(keyClaude);
    });

    it("waits for long-poll GET RID=rpc connection before posting AID=0 even when network latency exceeds handshakeDelayMs", async () => {
      const eventOrder = [];
      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildOtAQ7bResponse(), { status: 200 });
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_chan"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess" },
          });
        }
        if (url.includes("RID=rpc") && options.method === "GET") {
          await new Promise((r) => setTimeout(r, 80));
          eventOrder.push("poll_connected");
          const frame = buildReplyFrameBase64({ text: "Delayed poll OK", complete: true });
          return new Response(wrapWireFrames([frame]), { status: 200 });
        }
        if (url.includes("AID=0") && options.method === "POST") {
          eventOrder.push("post_aid_0");
          return new Response("8\n[1,1,7]", { status: 200 });
        }
        if (url.includes("AID=2") && options.method === "POST") {
          eventOrder.push("post_aid_2");
          return new Response("8\n[1,2,7]", { status: 200 });
        }
        return new Response("ok", { status: 200 });
      });

      const executor = new GeminiWebExecutor();
      const result = await executor.execute({
        model: "gemini-4-hydrogen",
        body: {
          messages: [{ role: "user", content: "Test poll ordering" }],
          _handshakeDelayMs: 5,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-poll-order", apiKey: VALID_COOKIE },
      });

      expect(result.response.status).toBe(200);
      expect(eventOrder).toEqual(["poll_connected", "post_aid_0", "post_aid_2"]);
    });
  });

  describe("8. Round 3 Native CDP Web Login, Edge Fallback & Strict Gemini pageCheck", () => {
    it("resolves Google Chrome first and falls back to Microsoft Edge or Brave when Chrome is absent", () => {
      const fakeEnv = {
        PROGRAMFILES: "C:\\Program Files",
        "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
        LOCALAPPDATA: "C:\\Users\\Test\\AppData\\Local",
      };

      const chromeWin = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
      const edgeWin = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

      // When both Chrome and Edge exist, Chrome wins
      expect(
        resolveSystemChromeExecutable(fakeEnv, (p) => p === chromeWin || p === edgeWin)
      ).toBe(chromeWin);

      // When only Edge exists, Edge fallback is selected
      expect(
        resolveSystemChromeExecutable(fakeEnv, (p) => p === edgeWin)
      ).toBe(edgeWin);

      // Explicit NINEROUTER_BROWSER_BIN override takes top priority
      expect(
        resolveSystemChromeExecutable(
          { ...fakeEnv, NINEROUTER_BROWSER_BIN: "D:\\Custom\\browser.exe" },
          (p) => p === "D:\\Custom\\browser.exe"
        )
      ).toBe("D:\\Custom\\browser.exe");
    });

    it("builds native browser launch args with loopback-only CDP and without --enable-automation", () => {
      const args = buildBrowserLaunchArgs({
        port: 54321,
        dir: "C:\\Data\\browser-profiles\\work",
        loginUrl: "https://gemini.google.com/app",
        platform: "win32",
      });

      expect(args).toContain("--remote-debugging-port=54321");
      expect(args).toContain("--remote-debugging-address=127.0.0.1");
      expect(args).toContain("--user-data-dir=C:\\Data\\browser-profiles\\work");
      expect(args).toContain("--new-window");
      expect(args[args.length - 1]).toBe("https://gemini.google.com/app");
      expect(args.some((a) => a.includes("enable-automation"))).toBe(false);
    });

    it("quotes Win32 Start-Process argument line so --user-data-dir paths with spaces and trailing backslashes stay intact", () => {
      const spaceDirArg =
        "--user-data-dir=C:\\Users\\My Name\\AppData\\Roaming\\9router\\browser-profiles\\default\\";
      expect(quoteWin32Arg(spaceDirArg)).toBe(
        '"--user-data-dir=C:\\Users\\My Name\\AppData\\Roaming\\9router\\browser-profiles\\default\\\\"'
      );
      expect(quoteWin32Arg("--new-window")).toBe("--new-window");
      expect(quoteWin32Arg("")).toBe('""');
      expect(quoteWin32Arg('arg with "quote"')).toBe('"arg with \\"quote\\""');

      const args = buildBrowserLaunchArgs({
        port: 55123,
        dir: "C:\\Users\\My Name\\AppData\\Roaming\\9router\\browser-profiles\\default",
        loginUrl: "https://gemini.google.com/app",
        platform: "win32",
      });
      const line = formatWin32ArgumentLine(args);
      expect(line).toContain(
        '"--user-data-dir=C:\\Users\\My Name\\AppData\\Roaming\\9router\\browser-profiles\\default"'
      );
      expect(line).toContain(" --new-window ");
      expect(line.endsWith("https://gemini.google.com/app")).toBe(true);
    });

    it("rejects anonymous Gemini /app pages that only have FdrFJe or .ql-editor, and passes only when oPEP7c/PI9WOb/SNlM0e is present", async () => {
      const config = getWebLoginConfig("gemini-web");

      const createMockDomContext = ({ wiz, html }) => ({
        pages: () => [
          {
            url: () => "https://gemini.google.com/app",
            evaluate: async (fn) => {
              const prevWindow = globalThis.window;
              const prevDoc = globalThis.document;
              globalThis.window = { WIZ_global_data: wiz };
              globalThis.document = {
                documentElement: { innerHTML: html },
                querySelector: (sel) => (sel.includes(".ql-editor") ? {} : null),
              };
              try {
                return await fn();
              } finally {
                globalThis.window = prevWindow;
                globalThis.document = prevDoc;
              }
            },
          },
        ],
      });

      // Guest /app page with FdrFJe, PI9WOb (guest server token), and .ql-editor composer but Lz8rbb: false and no email/SNlM0e
      const guestHtml =
        '<script>window.WIZ_global_data = {"FdrFJe":"-123456","PI9WOb":"guest_cams_token","Lz8rbb":false};</script><div class="ql-editor"></div>';
      const guestCtx = createMockDomContext({
        wiz: { FdrFJe: "-123456", PI9WOb: "guest_cams_token", Lz8rbb: false, cfb2h: "boq_gemini-web" },
        html: guestHtml,
      });
      expect(await config.pageCheck(guestCtx)).toBe(false);
      expect(parseGeminiAppPage(guestHtml).isAuthenticated).toBe(false);

      // Authenticated /app page with Lz8rbb: true or oPEP7c email or SNlM0e
      const authHtml =
        '<script>window.WIZ_global_data = {"oPEP7c":"user@gmail.com","PI9WOb":"CAMS_token","Lz8rbb":true};</script>';
      const authCtx = createMockDomContext({
        wiz: { FdrFJe: "-123456", oPEP7c: "user@gmail.com", PI9WOb: "CAMS_token", Lz8rbb: true },
        html: authHtml,
      });
      expect(await config.pageCheck(authCtx)).toBe(true);
      expect(parseGeminiAppPage(authHtml).isAuthenticated).toBe(true);
    });

    it("harvests multi-domain Google cookies and evaluates page state via createCdpContext()", async () => {
      const cdpCalls = [];
      const mockCdp = {
        async send(method, params = {}, sessionId = undefined) {
          cdpCalls.push({ method, params, sessionId });
          if (method === "Storage.getCookies") {
            return {
              cookies: [
                { name: "__Secure-1PSID", value: "psid_cdp_1", domain: ".google.com" },
                { name: "SAPISID", value: "sapisid_cdp_1", domain: ".google.com" },
                { name: "__Secure-1PSIDTS", value: "sidts_cdp_1", domain: "gemini.google.com" },
                { name: "unrelated", value: "ignore_me", domain: ".example.com" },
              ],
            };
          }
          if (method === "Target.attachToTarget") {
            return { sessionId: `sess_${params.targetId}` };
          }
          if (method === "Runtime.evaluate") {
            return { result: { type: "boolean", value: true } };
          }
          if (method === "Target.detachFromTarget") {
            return {};
          }
          return {};
        },
      };

      const context = createCdpContext(mockCdp, () => [
        { id: "tab_1", type: "page", url: "https://gemini.google.com/app" },
      ]);
      const config = getWebLoginConfig("gemini-web");
      const result = await harvest(context, config);

      expect(result.ready).toBe(true);
      expect(result.cookieHeader).toContain("__Secure-1PSID=psid_cdp_1");
      expect(result.cookieHeader).toContain("SAPISID=sapisid_cdp_1");
      expect(result.cookieHeader).toContain("__Secure-1PSIDTS=sidts_cdp_1");
      expect(result.cookieHeader).not.toContain("unrelated");
      expect(cdpCalls.map((c) => c.method)).toEqual([
        "Storage.getCookies",
        "Target.attachToTarget",
        "Runtime.evaluate",
        "Target.detachFromTarget",
      ]);
    });

    it("prevents .google.com.vn, accounts.google.com, expired cookies, and parent .google.com from clobbering gemini.google.com cookies during harvest()", async () => {
      expect(isGeminiRequestCookieDomain(".google.com")).toBe(true);
      expect(isGeminiRequestCookieDomain("google.com")).toBe(true);
      expect(isGeminiRequestCookieDomain("gemini.google.com")).toBe(true);
      expect(isGeminiRequestCookieDomain(".gemini.google.com")).toBe(true);
      expect(isGeminiRequestCookieDomain(".google.com.vn")).toBe(false);
      expect(isGeminiRequestCookieDomain("accounts.google.com")).toBe(false);
      expect(isGeminiRequestCookieDomain("mail.google.com")).toBe(false);

      const futureSec = Math.floor(Date.now() / 1000) + 3600;
      const expiredSec = Math.floor(Date.now() / 1000) - 60;

      const mockCdp = {
        async send(method, params = {}) {
          if (method === "Storage.getCookies") {
            return {
              cookies: [
                // Valid .google.com auth cookies
                { name: "__Secure-1PSID", value: "psid_valid_google_com", domain: ".google.com", expires: futureSec },
                { name: "SAPISID", value: "sapisid_valid_google_com", domain: ".google.com", expires: futureSec },
                { name: "__Secure-1PSIDTS", value: "sidts_valid_google_com", domain: ".google.com", expires: futureSec },
                // Valid host-specific gemini.google.com cookies
                { name: "OSID", value: "osid_valid_gemini_host", domain: "gemini.google.com", expires: futureSec },
                { name: "__Secure-OSID", value: "sec_osid_valid_gemini_host", domain: "gemini.google.com", expires: futureSec },
                // Regional .google.com.vn cookies appearing AFTER .google.com (must NOT overwrite!)
                { name: "__Secure-1PSID", value: "psid_wrong_vn_regional", domain: ".google.com.vn", expires: futureSec },
                { name: "SAPISID", value: "sapisid_wrong_vn_regional", domain: ".google.com.vn", expires: futureSec },
                // Sibling accounts.google.com cookies appearing AFTER gemini.google.com (must NOT overwrite!)
                { name: "OSID", value: "osid_wrong_accounts_subdomain", domain: "accounts.google.com", expires: futureSec },
                { name: "__Secure-OSID", value: "sec_osid_wrong_accounts_subdomain", domain: "accounts.google.com", expires: futureSec },
                // Broader parent .google.com cookie appearing AFTER gemini.google.com (must NOT overwrite host-specific OSID!)
                { name: "OSID", value: "osid_broader_parent", domain: ".google.com", expires: futureSec },
                // Expired cookie (must be dropped)
                { name: "STALE_TOKEN", value: "expired_val", domain: ".google.com", expires: expiredSec },
              ],
            };
          }
          if (method === "Target.attachToTarget") return { sessionId: `sess_${params.targetId}` };
          if (method === "Runtime.evaluate") return { result: { type: "boolean", value: true } };
          return {};
        },
      };

      const context = createCdpContext(mockCdp, () => [
        { id: "tab_1", type: "page", url: "https://gemini.google.com/app" },
      ]);
      const config = getWebLoginConfig("gemini-web");
      const result = await harvest(context, config);

      expect(result.ready).toBe(true);
      expect(result.cookieHeader).toContain("__Secure-1PSID=psid_valid_google_com");
      expect(result.cookieHeader).toContain("SAPISID=sapisid_valid_google_com");
      expect(result.cookieHeader).toContain("__Secure-1PSIDTS=sidts_valid_google_com");
      expect(result.cookieHeader).toContain("OSID=osid_valid_gemini_host");
      expect(result.cookieHeader).toContain("__Secure-OSID=sec_osid_valid_gemini_host");
      expect(result.cookieHeader).not.toContain("psid_wrong_vn_regional");
      expect(result.cookieHeader).not.toContain("sapisid_wrong_vn_regional");
      expect(result.cookieHeader).not.toContain("osid_wrong_accounts_subdomain");
      expect(result.cookieHeader).not.toContain("osid_broader_parent");
      expect(result.cookieHeader).not.toContain("STALE_TOKEN");
    });

    it("auto-recovers in ensureAccountReady when /app returns HTTP 200 Guest HTML (!isAuthenticated) via onProfileCookieRefresh", async () => {
      let appCalls = 0;
      let rotateCalls = 0;
      let profileRefreshCalls = 0;

      setGeminiWebFetchForTests(async (url, opts) => {
        if (url.endsWith("/app")) {
          appCalls += 1;
          const cookieHdr = opts?.headers?.cookie || opts?.headers?.Cookie || "";
          if (!cookieHdr.includes("fresh_chat_sidts")) {
            // Guest /app HTML: has PI9WOb and FdrFJe (so signedIn=true), but Lz8rbb=false and no email/SNlM0e
            return new Response(
              '<html><script>window.WIZ_global_data = {"PI9WOb":"guest_token","FdrFJe":"-111","Lz8rbb":false};</script></html>',
              { status: 200 }
            );
          }
          return new Response(
            buildAppPageHtml({ email: "pro-user@gmail.com", snlm0e: "at_token_pro_1" }),
            { status: 200 }
          );
        }
        if (url.includes("RotateCookies")) {
          rotateCalls += 1;
          return new Response("Unauthorized", { status: 401 });
        }
        if (url.includes("rpcids=otAQ7b")) {
          return new Response(buildOtAQ7bResponse(), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      });

      const state = await ensureAccountReady({
        connectionId: "conn-guest-app-recover",
        cookieStr: "__Secure-1PSID=psid_old; SAPISID=sap_old",
        forceRefresh: true,
        onProfileCookieRefresh: async () => {
          profileRefreshCalls += 1;
          return "__Secure-1PSID=psid_fresh; SAPISID=sap_fresh; __Secure-1PSIDTS=fresh_chat_sidts";
        },
      });

      expect(rotateCalls).toBe(1);
      expect(profileRefreshCalls).toBe(1);
      expect(appCalls).toBe(2);
      expect(state.email).toBe("pro-user@gmail.com");
      expect(state.snlm0e).toBe("at_token_pro_1");
    });

    it("supports cancelWebLogin during both 'opening' and 'waiting' session phases", async () => {
      let releaseOpening;
      const openingGate = new Promise((resolve) => {
        releaseOpening = resolve;
      });

      const session1 = await startWebLogin("gemini-web", "test-opening-cancel", {
        _runner: async () => {
          await openingGate;
        },
      });
      expect(session1.status).toBe("opening");
      expect(getWebLoginStatus("gemini-web")?.status).toBe("opening");
      expect(cancelWebLogin("gemini-web")).toBe(true);
      expect(getWebLoginStatus("gemini-web")?.status).toBe("cancelled");
      releaseOpening();
      await new Promise((r) => setTimeout(r, 10));

      let releaseWaiting;
      const waitingGate = new Promise((resolve) => {
        releaseWaiting = resolve;
      });

      await startWebLogin("gemini-web", "test-waiting-cancel", {
        _runner: async (sess) => {
          sess.status = "waiting";
          await waitingGate;
        },
      });
      expect(getWebLoginStatus("gemini-web")?.status).toBe("waiting");
      expect(cancelWebLogin("gemini-web")).toBe(true);
      expect(getWebLoginStatus("gemini-web")?.status).toBe("cancelled");
      releaseWaiting();
      await new Promise((r) => setTimeout(r, 10));
    });

    it("deletes custom browser profiles safely while rejecting 'default', path traversal, and busy profiles", async () => {
      // 1. Reject deleting "default"
      expect(() => deleteWebLoginProfile("default")).toThrowError(
        /Cannot delete the "default" browser profile/
      );
      try {
        deleteWebLoginProfile("default");
      } catch (err) {
        expect(err.status).toBe(400);
      }

      // 2. Reject path traversal or invalid characters
      for (const bad of ["", "../evil", "..\\evil", "foo/bar", "foo\\bar", "..", "."]) {
        let caught = null;
        try {
          deleteWebLoginProfile(bad);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeTruthy();
        expect(caught.status).toBe(400);
      }

      // 3. Reject deleting a profile that currently has an active login session
      let releaseBusy;
      const busyGate = new Promise((resolve) => {
        releaseBusy = resolve;
      });
      await startWebLogin("gemini-web", "busy-profile-test", {
        _runner: async () => {
          await busyGate;
        },
      });
      let busyErr = null;
      try {
        deleteWebLoginProfile("busy-profile-test");
      } catch (err) {
        busyErr = err;
      }
      expect(busyErr).toBeTruthy();
      expect(busyErr.status).toBe(409);
      cancelWebLogin("gemini-web");
      releaseBusy();
      await new Promise((r) => setTimeout(r, 15));

      // 4. Successfully delete an existing custom profile folder on disk
      const tempProfileName = "unit-test-deletable-profile";
      const targetDir = path.join(getWritableDataDir(), "browser-profiles", tempProfileName);
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(path.join(targetDir, "Preferences"), '{"test":true}', "utf8");
      expect(existsSync(targetDir)).toBe(true);

      const res = deleteWebLoginProfile(tempProfileName);
      expect(res.deleted).toBe(true);
      expect(res.profile).toBe(tempProfileName);
      expect(existsSync(targetDir)).toBe(false);
    });
  });

  describe("9. Gemini 4 Model Modes Fix, Mode Fallback, Empty-Stream Retry & Full Multimodal Upload", () => {
    const VALID_COOKIE = "__Secure-1PSID=psid_m9; SAPISID=sapisid_m9; __Secure-1PSIDTS=sidts_m9";

    function buildGemini4OtAQ7bResponse(status = ACCOUNT_STATUS_AVAILABLE) {
      const body = new Array(25).fill(null);
      body[14] = status;
      body[15] = [
        ["8c46e95b1a07cecc", "Auto", "Automatically chooses best model", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 6, "Auto"],
        ["56fdd199312815e2", "4 Hydrogen", "Fast all-around help", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 1, "4 Hydrogen"],
        ["e6fa609c3fa255c0", "4 Neon", "Solves complex problems", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 3, "4 Neon"],
        ["95a4c0abcba24364", "4 Carbon", "Advanced math & code", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 8, "4 Carbon"],
      ];
      body[16] = [16];
      body[17] = [106];
      body[24] = [
        null,
        [
          [
            ["", 1, false, null, "4 Hydrogen", "4 Hydrogen", "x", "y", null, null, false, null, "Everyday help", [], null, null, "Thinking level"],
            [
              [1, "Low", "Fast and efficient", false],
              [4, "Medium", "Balanced depth", false],
              [2, "High", "Extra thorough", false],
            ],
          ],
        ],
      ];
      return JSON.stringify([["wrb.fr", "otAQ7b", JSON.stringify(body)]]);
    }

    it("resolves 4 Hydrogen mode=1, maps 4 Neon/Carbon to family 'pro', allows gemini-3.8-pro on Pro accounts, and keeps 402 block on Auto-only", () => {
      expect(UNSUPPORTED_PROCESS_SESSION_MODES.has(1)).toBe(false);
      expect(UNSUPPORTED_PROCESS_SESSION_MODES.has(4)).toBe(true);
      const { status, models } = parseAccountModels(buildGemini4OtAQ7bResponse(ACCOUNT_STATUS_AVAILABLE));
      expect(status).toBe(ACCOUNT_STATUS_AVAILABLE);

      expect(models["56fdd199312815e2"].family).toBe("flash");
      expect(models.e6fa609c3fa255c0.family).toBe("pro");
      expect(models["95a4c0abcba24364"].family).toBe("pro");
      expect(models["8c46e95b1a07cecc"].family).toBeNull();
      expect(models["8c46e95b1a07cecc"].is_auto).toBe(true);

      // 4 Hydrogen reports mode=1 in otAQ7b -> resolveProcessSessionMode returns 1 (f80=1 as in live Chrome)
      expect(resolveProcessSessionMode("56fdd199312815e2", models)).toBe(1);
      expect(resolveProcessSessionMode("e6fa609c3fa255c0", models)).toBe(3);
      expect(resolveProcessSessionMode("95a4c0abcba24364", models)).toBe(8);

      // gemini-3.8-pro and gemini-3.1-pro pass validation on Pro account and select 4 Neon (mode=3) headers
      expect(() =>
        validateModelAccess("gemini-3.8-pro", { accountStatus: ACCOUNT_STATUS_AVAILABLE, accountModels: models })
      ).not.toThrow();
      expect(() =>
        validateModelAccess("gemini-3.1-pro", { accountStatus: ACCOUNT_STATUS_AVAILABLE, accountModels: models })
      ).not.toThrow();
      const proHeaders = getModelHeaders("gemini-3.8-pro", models);
      expect(JSON.parse(proHeaders[MODEL_HEADER_KEY])[4]).toBe("e6fa609c3fa255c0");

      // Free Auto-only account (status 1016) STILL blocks gemini-3.8-pro with 402
      const { models: freeModels } = parseAccountModels(buildGemini4OtAQ7bResponse(ACCOUNT_STATUS_AUTO_ONLY));
      expect(() =>
        validateModelAccess("gemini-3.8-pro", { accountStatus: ACCOUNT_STATUS_AUTO_ONLY, accountModels: freeModels })
      ).toThrow(/Auto-only/);
    });

    it("falls back automatically when processSession refuses a mode with 8\\n[1,3,7] and caches the working mode in state.modeOverrides", async () => {
      const state = getOrCreateAccountState("conn-mode-fallback", VALID_COOKIE);
      state.serverToken = "CAMS_tok";
      state.apiKey = "AIza_tok";
      state.accountModels = {
        "future-model-id": {
          id: "future-model-id",
          mode: 99, // Unknown future mode rejected by processSession
          family: "pro",
          available: true,
          headers: buildModelHeaders("future-model-id", 3, 12),
        },
      };

      const seenSetupModes = [];
      let currentAttemptMode = undefined;

      setGeminiWebFetchForTests(async (url, options) => {
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_fb"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_fb" },
          });
        }
        if (url.includes("AID=0") && options.method === "POST") {
          const pb = Buffer.from(new URLSearchParams(options.body).get("req0___data__"), "base64");
          const inner = pbWalk(pb, [1, 8, 5, 1]);
          currentAttemptMode = pbIntAt(inner, [80]);
          seenSetupModes.push(currentAttemptMode);
          return new Response("8\n[1,1,7]", { status: 200 });
        }
        if (url.includes("AID=2") && options.method === "POST") {
          // Reject mode 99 with 8\n[1,3,7], accept mode=null (omitted field 80)
          if (currentAttemptMode === 99) {
            return new Response("8\n[1,3,7]", { status: 200 });
          }
          return new Response("8\n[1,2,7]", { status: 200 });
        }
        if (url.includes("RID=rpc")) {
          const frame = buildReplyFrameBase64({ text: "Recovered via mode=null!", complete: true });
          return new Response(wrapWireFrames([frame]), { status: 200 });
        }
        return new Response("ok", { status: 200 });
      });

      const chunks1 = [];
      for await (const ev of runGeminiWebChatTurn({
        state,
        prompt: "Test fallback",
        model: "future-model-id",
        handshakeDelayMs: 0,
        turnSettleMs: 0,
      })) {
        if (ev.type === "text") chunks1.push(ev.delta);
      }

      expect(chunks1.join("")).toBe("Recovered via mode=null!");
      expect(seenSetupModes).toEqual([99, null]);
      expect(state.modeOverrides.get("future-model-id")).toBeNull();

      // Second turn uses cached mode=null immediately without hitting 99 again!
      const chunks2 = [];
      for await (const ev of runGeminiWebChatTurn({
        state,
        prompt: "Second turn",
        model: "future-model-id",
        handshakeDelayMs: 0,
        turnSettleMs: 0,
      })) {
        if (ev.type === "text") chunks2.push(ev.delta);
      }
      expect(chunks2.join("")).toBe("Recovered via mode=null!");
      expect(seenSetupModes).toEqual([99, null, null]);
      expect(new ModelModeRefusedError("refused", 99).status).toBe(400);
    });

    it("retries once on transient empty stream (!committed && !lastReasoning) before throwing 502", async () => {
      const state = getOrCreateAccountState("conn-empty-retry", VALID_COOKIE);
      state.serverToken = "CAMS_tok";
      state.apiKey = "AIza_tok";

      let pollAttempts = 0;
      setGeminiWebFetchForTests(async (url, options) => {
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_er"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_er" },
          });
        }
        if (url.includes("RID=rpc")) {
          pollAttempts += 1;
          if (pollAttempts === 1) {
            // Transient empty stream on attempt 1
            return new Response("", { status: 200 });
          }
          const frame = buildReplyFrameBase64({ text: "Succeeded on retry!", complete: true });
          return new Response(wrapWireFrames([frame]), { status: 200 });
        }
        return new Response("8\n[1,2,7]", { status: 200 });
      });

      const chunks = [];
      for await (const ev of runGeminiWebChatTurn({
        state,
        prompt: "Hello Carbon",
        model: "gemini-4-carbon",
        softRetries: 1,
        handshakeDelayMs: 0,
        turnSettleMs: 0,
      })) {
        if (ev.type === "text") chunks.push(ev.delta);
      }

      expect(pollAttempts).toBe(2);
      expect(chunks.join("")).toBe("Succeeded on retry!");
    });

    it("extracts attachments across OpenAI, Claude, Responses & AI SDK shapes and translates Claude document / Responses input_file", () => {
      const caps = getCapabilitiesForModel("gemini-web", "gemini-4-carbon");
      expect(caps).toMatchObject({
        vision: true,
        pdf: true,
        audioInput: true,
        videoInput: true,
      });

      const claudeTranslated = claudeToOpenAIRequest(
        "gemini-4-hydrogen",
        {
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Read this PDF and TXT" },
                {
                  type: "document",
                  title: "contract.pdf",
                  source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQK" },
                },
                {
                  type: "document",
                  title: "notes.txt",
                  source: { type: "text", media_type: "text/plain", data: "Secret code 7788" },
                },
                {
                  type: "image",
                  source: { type: "url", url: "https://example.com/photo.jpg" },
                },
              ],
            },
          ],
        },
        false
      );
      expect(claudeTranslated.messages[0].content).toHaveLength(4);
      expect(claudeTranslated.messages[0].content[1]).toEqual({
        type: "file",
        file: {
          filename: "contract.pdf",
          file_data: "data:application/pdf;base64,JVBERi0xLjQK",
        },
      });
      expect(claudeTranslated.messages[0].content[3]).toEqual({
        type: "image_url",
        image_url: { url: "https://example.com/photo.jpg" },
      });

      const responsesTranslated = openaiResponsesToOpenAIRequest(
        "gemini-4-hydrogen",
        {
          input: [
            {
              role: "user",
              content: [
                { type: "input_text", text: "Summarize PDF" },
                {
                  type: "input_file",
                  filename: "report.pdf",
                  file_data: "data:application/pdf;base64,JVBERi0xLjQK",
                },
              ],
            },
          ],
        },
        false
      );
      expect(responsesTranslated.messages[0].content[1]).toMatchObject({
        type: "file",
        file: {
          filename: "report.pdf",
          file_data: "data:application/pdf;base64,JVBERi0xLjQK",
        },
      });

      const extracted = extractAttachmentsFromMessages([
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
            { type: "video_url", video_url: { url: "data:video/mp4;base64,BB==" } },
            { type: "input_audio", input_audio: { data: "Q0M=", format: "wav" } },
            { type: "file", file: { filename: "spec.pdf", file_data: "data:application/pdf;base64,JVBERi0=" } },
            { type: "document", title: "readme.md", source: { type: "text", data: "# Hello" } },
          ],
          attachments: [{ url: "data:text/csv;base64,YSxiCg==", name: "data.csv", contentType: "text/csv" }],
        },
      ]);
      expect(extracted).toHaveLength(6);
    });

    it("uploads PDF + PNG + MP4 attachments end-to-end in GeminiWebExecutor with matching AID=0 & AID=2 protobuf descriptors", async () => {
      let uploadCounter = 0;
      let capturedAid0 = null;
      let capturedAid2 = null;

      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildGemini4OtAQ7bResponse(), { status: 200 });
        if (url.includes("content-push.googleapis.com/upload")) {
          if (options.method === "OPTIONS") return new Response("", { status: 200 });
          if (options.headers?.["x-goog-upload-command"] === "start") {
            uploadCounter += 1;
            return new Response("", {
              status: 200,
              headers: { "X-Goog-Upload-Url": `https://content-push.googleapis.com/upload/s_${uploadCounter}` },
            });
          }
          return new Response(`/contrib_service/ttl_1d/item_${uploadCounter}`, { status: 200 });
        }
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_mm"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_mm" },
          });
        }
        if (url.includes("AID=0") && options.method === "POST") {
          capturedAid0 = Buffer.from(new URLSearchParams(options.body).get("req0___data__"), "base64");
          return new Response("8\n[1,1,7]", { status: 200 });
        }
        if (url.includes("AID=2") && options.method === "POST") {
          capturedAid2 = Buffer.from(new URLSearchParams(options.body).get("req0___data__"), "base64");
          return new Response("8\n[1,2,7]", { status: 200 });
        }
        if (url.includes("RID=rpc")) {
          const frame = buildReplyFrameBase64({
            text: "Read PDF, PNG, and MP4 successfully!",
            answeredModelId: "56fdd199312815e2",
            answeredModelName: "4 Hydrogen",
            complete: true,
          });
          return new Response(wrapWireFrames([frame]), { status: 200 });
        }
        return new Response("ok", { status: 200 });
      });

      const uploadedDirect = await uploadGeminiAttachments(
        [
          {
            url: `data:application/pdf;base64,${Buffer.from("%PDF-1.4 mock").toString("base64")}`,
            name: "doc.pdf",
            mimeType: "application/pdf",
          },
        ],
        { cookieHeader: VALID_COOKIE }
      );
      expect(uploadedDirect[0]).toMatchObject({
        name: "doc.pdf",
        mimeType: "application/pdf",
        kind: 3,
      });

      uploadCounter = 0;
      const executor = new GeminiWebExecutor();
      const result = await executor.execute({
        model: "gemini-4-hydrogen",
        body: {
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "file",
                  file: {
                    filename: "secret.pdf",
                    file_data: `data:application/pdf;base64,${Buffer.from("%PDF-1.4 secret").toString("base64")}`,
                  },
                },
                {
                  type: "image_url",
                  image_url: {
                    url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                  },
                },
                {
                  type: "video_url",
                  video_url: {
                    url: `data:video/mp4;base64,${Buffer.from("ftypisom").toString("base64")}`,
                    name: "clip.mp4",
                  },
                },
              ],
            },
          ],
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-mm-all", apiKey: VALID_COOKIE },
      });

      expect(result.response.status).toBe(200);
      const json = await result.response.json();
      expect(json.choices[0].message.content).toBe("Read PDF, PNG, and MP4 successfully!");

      // Verify 4 Hydrogen encodes field 80 = 1 and field 81 = 1 in AID=0 setup (with field 79 omitted)
      const innerAid0 = pbWalk(capturedAid0, [1, 8, 5, 1]);
      expect(pbIntAt(innerAid0, [79])).toBeNull();
      expect(pbIntAt(innerAid0, [80])).toBe(1);
      expect(pbIntAt(innerAid0, [81])).toBe(1);

      // Verify all 3 attachments are present in AID=0 f1.f4 AND AID=2 f9.f3.f3
      const f1Aid0 = pbWalk(innerAid0, [1]);
      const aid0Atts = [...pbFields(f1Aid0)].filter(([f, w]) => f === 4 && w === 2).map(([, , v]) => v);
      const f3Aid2 = pbWalk(capturedAid2, [2, 9, 3]);
      const aid2Atts = [...pbFields(f3Aid2)].filter(([f, w]) => f === 3 && w === 2).map(([, , v]) => v);

      expect(aid0Atts).toHaveLength(3);
      expect(aid2Atts).toHaveLength(3);
      expect(pbWalkText(aid2Atts[0], [2])).toBe("secret.pdf");
      expect(pbIntAt(aid2Atts[0], [1, 2])).toBe(3); // file kind = 3
      expect(pbIntAt(aid2Atts[1], [1, 2])).toBe(1); // image kind = 1
      expect(pbWalkText(aid2Atts[2], [2])).toBe("clip.mp4");
      expect(pbIntAt(aid2Atts[2], [1, 2])).toBe(3); // video kind = 3
    });
  });

  describe("10. Model Selection (clientModelId in AID=0), Protobuf f38 Thinking & Auto Thinking Level", () => {
    const VALID_COOKIE = "__Secure-1PSID=psid_m10; SAPISID=sapisid_m10; __Secure-1PSIDTS=sidts_m10";

    function buildGemini4OtAQ7bResponse(status = ACCOUNT_STATUS_AVAILABLE) {
      const body = new Array(25).fill(null);
      body[14] = status;
      body[15] = [
        ["8c46e95b1a07cecc", "Auto", "Automatically chooses best model", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 6, "Auto"],
        ["56fdd199312815e2", "4 Hydrogen", "Fast all-around help", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 1, "4 Hydrogen"],
        ["e6fa609c3fa255c0", "4 Neon", "Solves complex problems", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 3, "4 Neon"],
        ["95a4c0abcba24364", "4 Carbon", "Advanced math & code", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 8, "4 Carbon"],
      ];
      body[16] = [16];
      body[17] = [106];
      body[24] = [
        null,
        [
          [
            ["", 3, false, null, "4 Neon", "4 Neon", "x", "y", null, null, false, null, "Complex help", [], null, null, "Thinking level"],
            [
              [1, "Low", "Fast and efficient", false],
              [4, "Medium", "Balanced depth", false],
              [2, "High", "Extra thorough", false],
            ],
          ],
        ],
      ];
      return JSON.stringify([["wrb.fr", "otAQ7b", JSON.stringify(body)]]);
    }

    it("resolves exact clientModelId for 4 Neon, 4 Carbon, 4 Hydrogen, gemini-3.8-pro & gemini-3.1-pro and encodes f1.f1.f2 in AID=0", () => {
      const { models } = parseAccountModels(buildGemini4OtAQ7bResponse());

      expect(resolveClientModelId("gemini-4-neon", models)).toBe("e6fa609c3fa255c0");
      expect(resolveClientModelId("gemini-4-neon-high", models)).toBe("e6fa609c3fa255c0");
      expect(resolveClientModelId("e6fa609c3fa255c0", models)).toBe("e6fa609c3fa255c0");

      expect(resolveClientModelId("gemini-4-carbon", models)).toBe("95a4c0abcba24364");
      expect(resolveClientModelId("gemini-4-carbon-medium", models)).toBe("95a4c0abcba24364");
      expect(resolveClientModelId("95a4c0abcba24364", models)).toBe("95a4c0abcba24364");

      expect(resolveClientModelId("gemini-4-hydrogen", models)).toBe("56fdd199312815e2");
      expect(resolveClientModelId("56fdd199312815e2", models)).toBe("56fdd199312815e2");

      expect(resolveClientModelId("gemini-3.8-pro", models)).toBe("e6fa609c3fa255c0");
      expect(resolveClientModelId("gemini-3.1-pro", models)).toBe("e6fa609c3fa255c0");

      // Round 10.1: When accountModels only contains an Auto entry (is_auto: true),
      // resolveClientModelId must skip the Auto entry and fall through to true Gemini 4 family IDs
      const autoOnlyModels = {
        cf41b0e0dd7d53e5: {
          id: "cf41b0e0dd7d53e5",
          label: "Auto",
          mode: 6,
          is_auto: true,
          headers: buildModelHeaders("cf41b0e0dd7d53e5"),
        },
      };
      expect(resolveClientModelId("gemini-4-neon-high", autoOnlyModels)).toBe("e6fa609c3fa255c0");
      expect(resolveClientModelId("gemini-4-carbon-high", autoOnlyModels)).toBe("95a4c0abcba24364");
      expect(resolveClientModelId("gemini-4-hydrogen-medium", autoOnlyModels)).toBe("56fdd199312815e2");

      // Default clientModelId stays GEMINI_CLIENT_ID when omitted
      const defaultSetup = buildProcessSessionSetup({ requestUuid: "uuid-def" });
      expect(pbWalkText(defaultSetup, [1, 1, 2])).toBe(GEMINI_CLIENT_ID);

      // Explicit clientModelId for 4 Neon with mode=3, thinkingLevelId=2 (High)
      const neonSetup = buildProcessSessionSetup({
        requestUuid: "uuid-neon",
        clientModelId: "e6fa609c3fa255c0",
        mode: 3,
        thinkingLevelId: 2,
      });
      expect(pbWalkText(neonSetup, [1, 1, 2])).toBe("e6fa609c3fa255c0");
      const inner = pbWalk(neonSetup, [1, 8, 5, 1]);
      expect(pbIntAt(inner, [80])).toBe(3);
      expect(pbIntAt(inner, [81])).toBe(2);
      expect(FRAME_THOUGHT_PATH).toEqual([2, 7, 1, 4, 4, 5, 38, 1, 1]);
    });

    it("streams and buffers reasoning_content from FRAME_THOUGHT_PATH (f38) without <ctrl94>thought tags, sends true 4 Neon clientModelId + mode=3 + High=2 in -bin headers, and emits x-9router-gemini-* headers", async () => {
      let capturedAid0 = null;
      let capturedCreateHttpHeaders = "";
      let capturedCreateHeaders = null;
      let capturedAid0Headers = null;
      let capturedAid2Headers = null;

      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildGemini4OtAQ7bResponse(), { status: 200 });
        if (url.includes("processSession") && options.body === "count=0") {
          capturedCreateHeaders = options.headers || {};
          capturedCreateHttpHeaders = new URL(url).searchParams.get("$httpHeaders") || "";
          return new Response('18\n[[0,["c","sid_neon"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_neon" },
          });
        }
        if (url.includes("AID=0") && options.method === "POST") {
          capturedAid0 = Buffer.from(new URLSearchParams(options.body).get("req0___data__"), "base64");
          capturedAid0Headers = options.headers || {};
          return new Response("8\n[1,1,7]", { status: 200 });
        }
        if (url.includes("AID=2") && options.method === "POST") {
          capturedAid2Headers = options.headers || {};
          return new Response("8\n[1,2,7]", { status: 200 });
        }
        if (url.includes("RID=rpc") && options.method === "GET") {
          // Pure Gemini 4 f38 thought snapshots (NO <ctrl94>thought in f2!)
          const f1 = buildReplyFrameBase64({
            thought: "**Step 1**\n\nAnalyzing factor pairs",
            answeredModelId: "e6fa609c3fa255c0",
            answeredModelName: "4 Neon",
          });
          const f2 = buildReplyFrameBase64({
            thought: "**Step 1**\n\nAnalyzing factor pairs and solving system.",
          });
          const f3 = buildReplyFrameBase64({
            thought: "**Step 1**\n\nAnalyzing factor pairs and solving system.",
            text: "The solution is x = 9",
          });
          const f4 = buildReplyFrameBase64({
            thought: "**Step 1**\n\nAnalyzing factor pairs and solving system.",
            text: "The solution is x = 9, y = 5.",
            cid: "c_neon_1",
            rid: "r_neon_1",
            rcid: "rc_neon_1",
            answeredModelId: "e6fa609c3fa255c0",
            answeredModelName: "4 Neon",
            complete: true,
          });
          return new Response(wrapWireFrames([f1, f2, f3, f4]), { status: 200 });
        }
        return new Response("ok", { status: 200 });
      });

      const executor = new GeminiWebExecutor();

      // 1. Streaming SSE verification
      const streamResult = await executor.execute({
        model: "gemini-4-neon-high",
        body: {
          messages: [{ role: "user", content: "Solve x*y=45, x-y=4" }],
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: true,
        credentials: { connectionId: "conn-neon-f38", apiKey: VALID_COOKIE },
      });

      expect(streamResult.response.status).toBe(200);
      expect(streamResult.response.headers.get("x-9router-gemini-model-id")).toBe("e6fa609c3fa255c0");
      expect(streamResult.response.headers.get("x-9router-gemini-thinking-level")).toBe("High");
      expect(streamResult.response.headers.get("x-9router-gemini-answered-model")).toBe("4 Neon");

      expect(pbWalkText(capturedAid0, [1, 1, 2])).toBe("e6fa609c3fa255c0");
      const innerAid0 = pbWalk(capturedAid0, [1, 8, 5, 1]);
      expect(pbIntAt(innerAid0, [80])).toBe(3);
      expect(pbIntAt(innerAid0, [81])).toBe(2);

      // Verify binary extension headers replace -jspb on count=0 ($httpHeaders + API headers), AID=0, AID=2
      for (const reqHdrs of [capturedCreateHeaders, capturedAid0Headers, capturedAid2Headers]) {
        expect(reqHdrs?.[MODEL_HEADER_KEY]).toBeUndefined();
        expect(reqHdrs?.["x-goog-ext-73010989-bin"]).toBe("CAA=");
        expect(reqHdrs?.["x-goog-ext-73010990-bin"]).toBe("CAAQABgA");
        expect(reqHdrs?.[MODEL_HEADER_BIN_KEY]).toBeTruthy();
      }
      const createHdrMap = Object.fromEntries(
        capturedCreateHttpHeaders.split("\r\n").map((line) => {
          const sep = line.indexOf(":");
          return sep >= 0 ? [line.slice(0, sep), line.slice(sep + 1)] : [line, ""];
        })
      );
      expect(createHdrMap["x-goog-ext-73010989-bin"]).toBe("CAA=");
      expect(createHdrMap["x-goog-ext-73010990-bin"]).toBe("CAAQABgA");
      expect(createHdrMap[MODEL_HEADER_BIN_KEY]).toBe(capturedAid0Headers[MODEL_HEADER_BIN_KEY]);

      const binBuf = Buffer.from(capturedAid0Headers[MODEL_HEADER_BIN_KEY], "base64");
      expect(pbWalkText(binBuf, [5])).toBe("e6fa609c3fa255c0");
      expect(pbIntAt(binBuf, [12])).toBe(3);
      expect(pbIntAt(binBuf, [15])).toBe(3);
      expect(pbIntAt(binBuf, [16])).toBe(2);

      const sseText = await streamResult.response.text();
      const chunks = sseText
        .split("\n")
        .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
        .map((l) => JSON.parse(l.slice(6)));

      const streamedReasoning = chunks
        .map((c) => c.choices?.[0]?.delta?.reasoning_content || "")
        .join("");
      const streamedAnswer = chunks
        .map((c) => c.choices?.[0]?.delta?.content || "")
        .join("");

      expect(streamedReasoning).toBe("**Step 1**\n\nAnalyzing factor pairs and solving system.");
      expect(streamedAnswer).toBe("The solution is x = 9, y = 5.");

      // 2. Non-streaming JSON verification
      const jsonResult = await executor.execute({
        model: "gemini-4-neon-high",
        body: {
          messages: [{ role: "user", content: "Solve x*y=45, x-y=4" }],
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-neon-f38", apiKey: VALID_COOKIE },
      });

      expect(jsonResult.response.status).toBe(200);
      expect(jsonResult.response.headers.get("x-9router-gemini-model-id")).toBe("e6fa609c3fa255c0");
      expect(jsonResult.response.headers.get("x-9router-gemini-thinking-level")).toBe("High");
      expect(jsonResult.response.headers.get("x-9router-gemini-answered-model")).toBe("4 Neon");

      const jsonBody = await jsonResult.response.json();
      expect(jsonBody.choices[0].message.reasoning_content).toBe(
        "**Step 1**\n\nAnalyzing factor pairs and solving system."
      );
      expect(jsonBody.choices[0].message.content).toBe("The solution is x = 9, y = 5.");
      expect(jsonBody.usage.completion_tokens_details.reasoning_tokens).toBeGreaterThan(0);
    });

    it("handles reasoning_effort='auto' without HTTP 400 (preserving model suffix level or defaulting to Low) and reads generationConfig.thinkingConfig.thinkingLevel", async () => {
      const seenConfigs = [];

      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildGemini4OtAQ7bResponse(), { status: 200 });
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_auto"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_auto" },
          });
        }
        if (url.includes("AID=0") && options.method === "POST") {
          const pb = Buffer.from(new URLSearchParams(options.body).get("req0___data__"), "base64");
          const inner = pbWalk(pb, [1, 8, 5, 1]);
          seenConfigs.push({
            clientModelId: pbWalkText(pb, [1, 1, 2]),
            mode: pbIntAt(inner, [80]),
            level: pbIntAt(inner, [81]),
          });
          return new Response("8\n[1,1,7]", { status: 200 });
        }
        if (url.includes("AID=2") && options.method === "POST") {
          return new Response("8\n[1,2,7]", { status: 200 });
        }
        if (url.includes("RID=rpc")) {
          const frame = buildReplyFrameBase64({
            text: "OK",
            answeredModelId: "95a4c0abcba24364",
            answeredModelName: "4 Carbon",
            complete: true,
          });
          return new Response(wrapWireFrames([frame]), { status: 200 });
        }
        return new Response("ok", { status: 200 });
      });

      const executor = new GeminiWebExecutor();

      // Case 1: gemini-4-neon + reasoning_effort: "auto" -> no 400, defaults to Low (1)
      const resAutoBase = await executor.execute({
        model: "gemini-4-neon",
        body: {
          messages: [{ role: "user", content: "Ping 1" }],
          reasoning_effort: "auto",
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-think-auto", apiKey: VALID_COOKIE },
      });
      expect(resAutoBase.response.status).toBe(200);
      expect(resAutoBase.response.headers.get("x-9router-gemini-thinking-level")).toBe("Low");

      // Case 2: gemini-4-neon-high + reasoning_effort: "auto" -> preserves High (2) suffix!
      const resAutoSuffix = await executor.execute({
        model: "gemini-4-neon-high",
        body: {
          messages: [{ role: "user", content: "Ping 2" }],
          reasoning_effort: "auto",
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-think-auto", apiKey: VALID_COOKIE },
      });
      expect(resAutoSuffix.response.status).toBe(200);
      expect(resAutoSuffix.response.headers.get("x-9router-gemini-thinking-level")).toBe("High");

      // Case 3: gemini-4-carbon + generationConfig.thinkingConfig.thinkingLevel: "high" -> sends Carbon ID, mode=8, High (2)
      const resGenConfig = await executor.execute({
        model: "gemini-4-carbon",
        body: {
          messages: [{ role: "user", content: "Ping 3" }],
          generationConfig: { thinkingConfig: { thinkingLevel: "high" } },
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-think-auto", apiKey: VALID_COOKIE },
      });
      expect(resGenConfig.response.status).toBe(200);
      expect(resGenConfig.response.headers.get("x-9router-gemini-model-id")).toBe("95a4c0abcba24364");
      expect(resGenConfig.response.headers.get("x-9router-gemini-thinking-level")).toBe("High");
      expect(resGenConfig.response.headers.get("x-9router-gemini-answered-model")).toBe("4 Carbon");

      // Case 4: Truly invalid thinking level still returns HTTP 400
      const resInvalid = await executor.execute({
        model: "gemini-4-neon",
        body: {
          messages: [{ role: "user", content: "Ping 4" }],
          reasoning_effort: "impossible",
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-think-auto", apiKey: VALID_COOKIE },
      });
      expect(resInvalid.response.status).toBe(400);

      expect(seenConfigs).toEqual([
        { clientModelId: "e6fa609c3fa255c0", mode: 3, level: 1 },
        { clientModelId: "e6fa609c3fa255c0", mode: 3, level: 2 },
        { clientModelId: "95a4c0abcba24364", mode: 8, level: 2 },
      ]);
    });

    it("sends matching x-goog-ext-525001261-bin (f15 mode + f16 thinkingLevelId) across Neon & Hydrogen Medium/High in $httpHeaders and AID=0", async () => {
      const seenTurns = [];

      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildGemini4OtAQ7bResponse(), { status: 200 });
        if (url.includes("processSession") && options.body === "count=0") {
          const httpHdrs = new URL(url).searchParams.get("$httpHeaders") || "";
          const binLine = httpHdrs
            .split("\r\n")
            .find((l) => l.startsWith(`${MODEL_HEADER_BIN_KEY}:`));
          const createBinB64 = binLine ? binLine.slice(MODEL_HEADER_BIN_KEY.length + 1) : "";
          seenTurns.push({
            createBinB64,
            hasAux73010989: httpHdrs.includes("x-goog-ext-73010989-bin:CAA="),
            hasAux73010990: httpHdrs.includes("x-goog-ext-73010990-bin:CAAQABgA"),
          });
          return new Response('18\n[[0,["c","sid_bin_matrix"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_bin_matrix" },
          });
        }
        if (url.includes("AID=0") && options.method === "POST") {
          const aid0BinB64 = options.headers?.[MODEL_HEADER_BIN_KEY] || "";
          seenTurns[seenTurns.length - 1].aid0BinB64 = aid0BinB64;
          return new Response("8\n[1,1,7]", { status: 200 });
        }
        if (url.includes("AID=2") && options.method === "POST") {
          return new Response("8\n[1,2,7]", { status: 200 });
        }
        if (url.includes("RID=rpc")) {
          return new Response(wrapWireFrames([buildReplyFrameBase64({ text: "ok", complete: true })]), {
            status: 200,
          });
        }
        return new Response("ok", { status: 200 });
      });

      const executor = new GeminiWebExecutor();
      const matrix = [
        { model: "gemini-4-neon-medium", expectedCid: "e6fa609c3fa255c0", expectedMode: 3, expectedLevel: 4 },
        { model: "gemini-4-neon-high", expectedCid: "e6fa609c3fa255c0", expectedMode: 3, expectedLevel: 2 },
        { model: "gemini-4-hydrogen-medium", expectedCid: "56fdd199312815e2", expectedMode: 1, expectedLevel: 4 },
        { model: "gemini-4-hydrogen-high", expectedCid: "56fdd199312815e2", expectedMode: 1, expectedLevel: 2 },
      ];

      for (let i = 0; i < matrix.length; i += 1) {
        const tc = matrix[i];
        const res = await executor.execute({
          model: tc.model,
          body: {
            messages: [{ role: "user", content: `Prompt ${i}` }],
            _handshakeDelayMs: 0,
            _turnSettleMs: 0,
          },
          stream: false,
          credentials: { connectionId: "conn-bin-matrix", apiKey: VALID_COOKIE },
        });
        expect(res.response.status).toBe(200);
        const turn = seenTurns[i];
        expect(turn.hasAux73010989).toBe(true);
        expect(turn.hasAux73010990).toBe(true);
        expect(turn.createBinB64).toBe(turn.aid0BinB64);

        const binBuf = Buffer.from(turn.aid0BinB64, "base64");
        expect(pbWalkText(binBuf, [5])).toBe(tc.expectedCid);
        expect(pbIntAt(binBuf, [15])).toBe(tc.expectedMode);
        expect(pbIntAt(binBuf, [16])).toBe(tc.expectedLevel);
      }
    });
  });

  describe("11. Session Leak Prevention, True Delta-Sync, Self-Healing, Per-Connection Slots & Tool Reasoning/Usage", () => {
    const VALID_COOKIE = "__Secure-1PSID=psid_m11; SAPISID=sapisid_m11; __Secure-1PSIDTS=sidts_m11";

    function decodeAid2Message(bodyData) {
      const pb = Buffer.from(new URLSearchParams(bodyData).get("req0___data__"), "base64");
      const convMsg = pbWalk(pb, [2, 2]);
      const cid = convMsg ? pbWalkText(convMsg, [1]) : null;
      const rid = convMsg ? pbWalkText(convMsg, [2]) : null;
      const rcid = convMsg ? pbWalkText(convMsg, [3]) : null;
      const prompt = pbWalkText(pb, [2, 9, 1]) || "";
      return { cid, rid, rcid, prompt };
    }

    it("prevents cross-session leak: two unrelated single-turn chats sharing providerSessionId with explicitSessionId=null send conversation=null", async () => {
      const seenTurns = [];
      let turnCounter = 0;

      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildOtAQ7bResponse(), { status: 200 });
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_leak"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_leak" },
          });
        }
        if (url.includes("AID=2") && options.method === "POST") {
          seenTurns.push(decodeAid2Message(options.body));
          return new Response("8\n[1,2,7]", { status: 200 });
        }
        if (url.includes("RID=rpc")) {
          turnCounter += 1;
          const frame = buildReplyFrameBase64({
            text: `Reply ${turnCounter}`,
            cid: `c_single_${turnCounter}`,
            rid: `r_single_${turnCounter}`,
            rcid: `rc_single_${turnCounter}`,
            complete: true,
          });
          return new Response(wrapWireFrames([frame]), { status: 200 });
        }
        return new Response("8\n[1,1,7]", { status: 200 });
      });

      const executor = new GeminiWebExecutor();

      // Simulate chatCore passing shared deriveSessionId(connectionId) in providerSessionId while explicitSessionId is null
      const r1 = await executor.execute({
        model: "gemini-4-hydrogen",
        body: {
          messages: [{ role: "user", content: "Remember KIWI-3319" }],
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-leak-test", apiKey: VALID_COOKIE },
        providerSessionId: "shared-connection-uuid-999",
        explicitSessionId: null,
      });
      expect(r1.response.status).toBe(200);
      expect(r1.response.headers.get("x-9router-gemini-session-mode")).toBe("full");

      const r2 = await executor.execute({
        model: "gemini-4-hydrogen",
        body: {
          messages: [{ role: "user", content: "Unrelated fresh single-turn question: what is 2+2?" }],
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-leak-test", apiKey: VALID_COOKIE },
        providerSessionId: "shared-connection-uuid-999",
        explicitSessionId: null,
      });
      expect(r2.response.status).toBe(200);
      expect(r2.response.headers.get("x-9router-gemini-session-mode")).toBe("full");

      expect(seenTurns).toHaveLength(2);
      expect(seenTurns[0].cid).toBeNull();
      expect(seenTurns[1].cid).toBeNull();
    });

    it("executes true O(1) Delta-Sync across OpenCode tool loops (reusing cid + toolNonce without re-sending system/tools or re-uploading Turn 1 images) and resets to full on /compact or system change", async () => {
      const aid0Turns = [];
      const aid2Turns = [];
      let uploadCount = 0;
      let turnNum = 0;
      let capturedTurn1Nonce = "";

      const tools = [
        {
          type: "function",
          function: {
            name: "read_file",
            description: "Read file from workspace",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        },
      ];

      let resolveAid2Sent = null;
      let aid2SentPromise = null;

      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildOtAQ7bResponse(), { status: 200 });
        if (url.includes("content-push.googleapis.com/upload")) {
          if (options.method === "OPTIONS") return new Response("", { status: 200 });
          if (options.headers?.["x-goog-upload-command"] === "start") {
            uploadCount += 1;
            return new Response("", {
              status: 200,
              headers: { "X-Goog-Upload-Url": `https://content-push.googleapis.com/upload/u_${uploadCount}` },
            });
          }
          return new Response(`/contrib_service/ttl_1d/img_${uploadCount}`, { status: 200 });
        }
        if (url.includes("processSession") && options.body === "count=0") {
          aid2SentPromise = new Promise((resolve) => {
            resolveAid2Sent = resolve;
          });
          return new Response('18\n[[0,["c","sid_delta"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_delta" },
          });
        }
        if (url.includes("AID=0") && options.method === "POST") {
          aid0Turns.push(Buffer.from(new URLSearchParams(options.body).get("req0___data__"), "base64"));
          return new Response("8\n[1,1,7]", { status: 200 });
        }
        if (url.includes("AID=2") && options.method === "POST") {
          const decoded = decodeAid2Message(options.body);
          aid2Turns.push(decoded);
          const nonceMatch = /"_nonce":\s*"([^"]+)"/.exec(decoded.prompt);
          if (!capturedTurn1Nonce && nonceMatch) {
            capturedTurn1Nonce = nonceMatch[1];
          }
          resolveAid2Sent?.();
          return new Response("8\n[1,2,7]", { status: 200 });
        }
        if (url.includes("RID=rpc")) {
          const waitAid2 = aid2SentPromise;
          const streamBody = new ReadableStream({
            async start(ctrl) {
              await waitAid2;
              turnNum += 1;
              let frame;
              if (turnNum === 1) {
                // Turn 1: model emits tool call with Turn 1's _nonce
                frame = buildReplyFrameBase64({
                  thought: "Need to inspect package.json first",
                  text: `<tool>{"name":"read_file","arguments":{"path":"package.json"},"_nonce":"${capturedTurn1Nonce}"}</tool>`,
                  cid: "c_delta_1",
                  rid: "r_delta_1",
                  rcid: "rc_delta_1",
                  complete: true,
                });
              } else if (turnNum === 2) {
                // Turn 2 (Delta): model emits a second tool call STILL using Turn 1's _nonce!
                frame = buildReplyFrameBase64({
                  thought: "Checking tsconfig next",
                  text: `<tool>{"name":"read_file","arguments":{"path":"tsconfig.json"},"_nonce":"${capturedTurn1Nonce}"}</tool>`,
                  cid: "c_delta_1",
                  rid: "r_delta_2",
                  rcid: "rc_delta_2",
                  complete: true,
                });
              } else {
                frame = buildReplyFrameBase64({
                  text: "Compacted turn answer",
                  cid: "c_opencode_new",
                  rid: "r_opencode_new",
                  rcid: "rc_opencode_new",
                  complete: true,
                });
              }
              ctrl.enqueue(new TextEncoder().encode(wrapWireFrames([frame])));
              ctrl.close();
            },
          });
          return new Response(streamBody, { status: 200 });
        }
        return new Response("8\n[1,1,7]", { status: 200 });
      });

      const executor = new GeminiWebExecutor();
      const systemPrompt = "You are OpenCode Build Agent with 30KB instructions.";
      const pngUri =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

      // Turn 1 (Full): system + user + image + tools
      const turn1Messages = [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: [
            { type: "text", text: "Inspect project config from screenshot" },
            { type: "image_url", image_url: { url: pngUri } },
          ],
        },
      ];
      const res1 = await executor.execute({
        model: "gemini-4-neon",
        body: {
          messages: turn1Messages,
          tools: structuredClone(tools),
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-delta", apiKey: VALID_COOKIE },
        explicitSessionId: null,
      });

      expect(res1.response.status).toBe(200);
      expect(res1.response.headers.get("x-9router-gemini-session-mode")).toBe("full");
      expect(res1.response.headers.get("x-9router-gemini-cid")).toBe("c_delta_1");
      expect(pbWalk(aid0Turns[0], [1, 8, 5, 1, 72])).toBeNull();
      expect(uploadCount).toBe(1);
      const json1 = await res1.response.json();
      expect(json1.choices[0].finish_reason).toBe("tool_calls");
      expect(json1.choices[0].message.reasoning_content).toBe("Need to inspect package.json first");

      // Turn 2 (Delta): append assistant tool_call + tool result
      const turn2Messages = [
        ...turn1Messages,
        {
          role: "assistant",
          content: null,
          tool_calls: json1.choices[0].message.tool_calls,
        },
        {
          role: "tool",
          tool_call_id: json1.choices[0].message.tool_calls[0].id,
          content: '{"name":"demo","version":"1.0.0"}',
        },
      ];
      const res2 = await executor.execute({
        model: "gemini-4-neon",
        body: {
          messages: turn2Messages,
          tools: structuredClone(tools),
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-delta", apiKey: VALID_COOKIE },
        explicitSessionId: null,
      });

      expect(res2.response.status).toBe(200);
      expect(res2.response.headers.get("x-9router-gemini-session-mode")).toBe("delta");
      expect(res2.response.headers.get("x-9router-gemini-cid")).toBe("c_delta_1");
      // Image from Turn 1 was NOT re-uploaded!
      expect(uploadCount).toBe(1);
      // Round 11.1: AID=0 setup MUST carry inner.f72.f1 = "c_delta_1" AND AID=2 carries [cid, rid, rcid]!
      expect(pbWalkText(aid0Turns[1], [1, 8, 5, 1, 72, 1])).toBe("c_delta_1");
      expect(aid2Turns[1].cid).toBe("c_delta_1");
      expect(aid2Turns[1].prompt).toContain("Tool result [gwe-");
      expect(aid2Turns[1].prompt).toContain(`"_nonce": "${capturedTurn1Nonce}"`);
      expect(aid2Turns[1].prompt).not.toContain(systemPrompt);
      expect(aid2Turns[1].prompt).not.toContain("Inspect project config from screenshot");

      // Turn 2's tool call with Turn 1's _nonce was accepted cleanly!
      const json2 = await res2.response.json();
      expect(json2.choices[0].finish_reason).toBe("tool_calls");
      expect(json2.choices[0].message.tool_calls[0].function.arguments).toBe(
        '{"path":"tsconfig.json"}'
      );

      // Turn 3 (System prompt changed: Plan <-> Build mode switch, OR /compact history rewrite) -> resets to full (conversation=null)!
      const turn3ChangedSystem = [
        { role: "system", content: "You are OpenCode PLAN Agent (read-only mode)." },
        ...turn2Messages.slice(1),
        {
          role: "assistant",
          content: null,
          tool_calls: json2.choices[0].message.tool_calls,
        },
        {
          role: "tool",
          tool_call_id: json2.choices[0].message.tool_calls[0].id,
          content: '{"compilerOptions":{"strict":true}}',
        },
      ];
      const res3 = await executor.execute({
        model: "gemini-4-neon",
        body: {
          messages: turn3ChangedSystem,
          tools: structuredClone(tools),
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-delta", apiKey: VALID_COOKIE },
        explicitSessionId: null,
      });

      expect(res3.response.status).toBe(200);
      expect(res3.response.headers.get("x-9router-gemini-session-mode")).toBe("full");
      expect(pbWalk(aid0Turns[2], [1, 8, 5, 1, 72])).toBeNull();
      expect(aid2Turns[2].cid).toBeNull();
      expect(aid2Turns[2].prompt).toContain("You are OpenCode PLAN Agent");
    });

    it("self-heals automatically from Delta -> Full when an active cid expires (BardErrorInfo 1050)", async () => {
      const aid2Attempts = [];
      let rpcCall = 0;

      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildOtAQ7bResponse(), { status: 200 });
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_heal"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_heal" },
          });
        }
        if (url.includes("AID=2") && options.method === "POST") {
          aid2Attempts.push(decodeAid2Message(options.body));
          return new Response("8\n[1,2,7]", { status: 200 });
        }
        if (url.includes("RID=rpc")) {
          rpcCall += 1;
          if (rpcCall === 1) {
            // Turn 1 succeeds
            const frame = buildReplyFrameBase64({
              text: "Turn 1 OK",
              cid: "c_stale_99",
              rid: "r_stale_99",
              rcid: "rc_stale_99",
              complete: true,
            });
            return new Response(wrapWireFrames([frame]), { status: 200 });
          }
          if (rpcCall === 2) {
            // Turn 2 Delta attempt fails with BardErrorInfo 1050 (stale/inconsistent cid)
            const errPayload = JSON.stringify([
              [
                "wrb.fr",
                null,
                null,
                null,
                null,
                [8, null, [["type.googleapis.com/assistant.boq.bard.application.BardErrorInfo", [1050]]]],
              ],
            ]);
            return new Response(errPayload, { status: 200 });
          }
          // Turn 2 self-healed Full retry succeeds!
          const frame = buildReplyFrameBase64({
            text: "Self-healed Full answer!",
            cid: "c_fresh_100",
            rid: "r_fresh_100",
            rcid: "rc_fresh_100",
            complete: true,
          });
          return new Response(wrapWireFrames([frame]), { status: 200 });
        }
        return new Response("8\n[1,1,7]", { status: 200 });
      });

      const executor = new GeminiWebExecutor();
      await executor.execute({
        model: "gemini-4-neon",
        body: {
          messages: [{ role: "user", content: "Start session about architecture" }],
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: false,
        credentials: { connectionId: "conn-heal", apiKey: VALID_COOKIE },
        explicitSessionId: "sess-heal-1",
      });

      const res2 = await executor.execute({
        model: "gemini-4-neon",
        body: {
          messages: [
            { role: "user", content: "Start session about architecture" },
            { role: "assistant", content: "Turn 1 OK" },
            { role: "user", content: "Now explain the database layer" },
          ],
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
        },
        stream: true,
        credentials: { connectionId: "conn-heal", apiKey: VALID_COOKIE },
        explicitSessionId: "sess-heal-1",
      });

      expect(res2.response.status).toBe(200);
      expect(res2.response.headers.get("x-9router-gemini-session-mode")).toBe("full");
      const sseText = await res2.response.text();
      expect(sseText).toContain("Self-healed Full answer!");

      // Attempt 1 of Turn 2 tried Delta with c_stale_99; Attempt 2 retried Full with cid=null and full history!
      expect(aid2Attempts).toHaveLength(3);
      expect(aid2Attempts[1].cid).toBe("c_stale_99");
      expect(aid2Attempts[1].prompt).toBe("Now explain the database layer");
      expect(aid2Attempts[2].cid).toBeNull();
      expect(aid2Attempts[2].prompt).toContain("Start session about architecture");
      expect(aid2Attempts[2].prompt).toContain("Now explain the database layer");
    });

    it("isolates per-connection slots in sessionStore, supports stateful 1-message explicit sessions, and preserves reasoning_content + usage in buildToolModeResponse", async () => {
      // 1. Per-connection slot isolation: saving acc-B on the same sessionKey does NOT overwrite acc-A's slot!
      saveConversationState("sess-multi-acc", {
        connectionId: "acc-A",
        cid: "c_acc_A",
        rid: "r_acc_A",
        rcid: "rc_acc_A",
        model: "gemini-4-neon",
        turnIndex: 2,
      });
      saveConversationState("sess-multi-acc", {
        connectionId: "acc-B",
        cid: "c_acc_B",
        rid: "r_acc_B",
        rcid: "rc_acc_B",
        model: "gemini-4-neon",
        turnIndex: 1,
      });

      expect(getConversationState("sess-multi-acc", "acc-A", "gemini-4-neon")?.cid).toBe("c_acc_A");
      expect(getConversationState("sess-multi-acc", "acc-B", "gemini-4-neon")?.cid).toBe("c_acc_B");

      clearConnectionConversationState("sess-multi-acc", "acc-B");
      expect(getConversationState("sess-multi-acc", "acc-B", "gemini-4-neon")).toBeNull();
      expect(getConversationState("sess-multi-acc", "acc-A", "gemini-4-neon")?.cid).toBe("c_acc_A");

      // 2. Stateful explicit-session client sending only 1 message per turn preserves cid & sessionMode="stateful"
      const seenCids = [];
      let turnIdx = 0;
      setGeminiWebFetchForTests(async (url, options) => {
        if (url.endsWith("/app")) return new Response(buildAppPageHtml(), { status: 200 });
        if (url.includes("rpcids=otAQ7b")) return new Response(buildOtAQ7bResponse(), { status: 200 });
        if (url.includes("processSession") && options.body === "count=0") {
          return new Response('18\n[[0,["c","sid_st"]]]', {
            status: 200,
            headers: { "X-HTTP-Session-Id": "gsess_st" },
          });
        }
        if (url.includes("AID=2") && options.method === "POST") {
          seenCids.push(decodeAid2Message(options.body).cid);
          return new Response("8\n[1,2,7]", { status: 200 });
        }
        if (url.includes("RID=rpc")) {
          turnIdx += 1;
          const frame = buildReplyFrameBase64({
            text: `Stateful ${turnIdx}`,
            cid: "c_stateful_77",
            rid: `r_st_${turnIdx}`,
            rcid: `rc_st_${turnIdx}`,
            complete: true,
          });
          return new Response(wrapWireFrames([frame]), { status: 200 });
        }
        return new Response("8\n[1,1,7]", { status: 200 });
      });

      const executor = new GeminiWebExecutor();
      await executor.execute({
        model: "gemini-4-hydrogen",
        body: { messages: [{ role: "user", content: "My name is Linh" }], _handshakeDelayMs: 0, _turnSettleMs: 0 },
        stream: false,
        credentials: { connectionId: "conn-st", apiKey: VALID_COOKIE },
        explicitSessionId: "my-stateful-sid",
      });
      const st2 = await executor.execute({
        model: "gemini-4-hydrogen",
        body: { messages: [{ role: "user", content: "What is my name?" }], _handshakeDelayMs: 0, _turnSettleMs: 0 },
        stream: false,
        credentials: { connectionId: "conn-st", apiKey: VALID_COOKIE },
        explicitSessionId: "my-stateful-sid",
      });
      expect(st2.response.headers.get("x-9router-gemini-session-mode")).toBe("stateful");
      expect(seenCids).toEqual([null, "c_stateful_77"]);

      // 3. buildToolModeResponse preserves reasoning_content & usage in both JSON and SSE stream
      const requestedTools = [{ type: "function", function: { name: "run_test", parameters: {} } }];
      const makeBuffered = () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl-tool-1",
            object: "chat.completion",
            created: 1700000000,
            model: "gemini-4-neon",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: '<tool>{"name":"run_test","arguments":{"suite":"unit"}}</tool>',
                  reasoning_content: "Planning to run unit tests first.",
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );

      const jsonToolRes = await buildToolModeResponse(makeBuffered(), requestedTools, false, {
        cid: "chatcmpl-tool-1",
        created: 1700000000,
        model: "gemini-4-neon",
        idSeed: "gwe",
      });
      const jsonToolBody = await jsonToolRes.json();
      expect(jsonToolBody.choices[0].message.reasoning_content).toBe(
        "Planning to run unit tests first."
      );
      expect(jsonToolBody.choices[0].message.tool_calls[0].function.name).toBe("run_test");
      expect(jsonToolBody.usage).toEqual({ prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 });

      const sseToolRes = await buildToolModeResponse(makeBuffered(), requestedTools, true, {
        cid: "chatcmpl-tool-1",
        created: 1700000000,
        model: "gemini-4-neon",
        idSeed: "gwe",
      });
      const sseToolText = await sseToolRes.text();
      const sseChunks = sseToolText
        .split("\n")
        .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
        .map((l) => JSON.parse(l.slice(6)));
      expect(sseChunks.some((c) => c.choices?.[0]?.delta?.reasoning_content === "Planning to run unit tests first.")).toBe(true);
      expect(sseChunks.some((c) => c.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === "run_test")).toBe(true);
      expect(sseChunks[sseChunks.length - 1].usage).toEqual({
        prompt_tokens: 42,
        completion_tokens: 18,
        total_tokens: 60,
      });
      expect(buildGeminiDeltaPrompt([{ role: "user", content: "Ping" }])).toBe("Ping");
    });

    it("parses multi-frame & chunked WebChannel payloads, handles null pollResponse error, and retries ECONNRESET on count=0", async () => {
      // 1. Multi-frame & chunked TCP packets
      const f1 = extractWebChannelFrames('25\n[[3,["frameA"]],[4,["frameB"]]]\n');
      expect(f1.remaining).toBe("");
      expect(f1.frames).toEqual([
        { id: "3", raw: "frameA" },
        { id: "4", raw: "frameB" },
      ]);

      const half = extractWebChannelFrames('40\n[[5,["partial');
      expect(half.frames).toEqual([]);
      expect(half.remaining).toBe('[[5,["partial');
      const full = extractWebChannelFrames(`${half.remaining}Payload\\""]],[6,["noop"]],[7,["er",null,null,null,null,1050]]]`);
      expect(full.remaining).toBe("");
      expect(full.frames).toEqual([
        { id: "5", raw: 'partialPayload"' },
        { id: "6", raw: "noop" },
        { id: "7", raw: '["er",null,null,null,null,1050]' },
      ]);

      // 2. Null pollResponse error path does not mask original fetch failure
      resetAccountStatesForTests();
      const errState = getOrCreateAccountState(
        "conn-poll-err",
        "__Secure-1PSID=psid_poll_err; SAPISID=sapi_poll_err; __Secure-1PSIDTS=sidts_poll_err"
      );
      errState.snlm0e = "AJv_err";
      errState.serverToken = "CAMS_err";
      errState.apiKey = "AIza_err";

      setGeminiWebFetchForTests(async (url, opts) => {
        const sUrl = String(url);
        if (sUrl.includes("processSession") && opts?.method === "POST" && sUrl.includes("RID=")) {
          return new Response(`[[0,["c","sid_err"]]]`, {
            status: 200,
            headers: { "x-http-session-id": "gs_err" },
          });
        }
        if (sUrl.includes("processSession") && opts?.method === "GET") {
          throw new Error("poll socket refused");
        }
        return new Response("[[0,[\"noop\"]]]", { status: 200 });
      });

      const pollErrGen = runProcessSessionTurn({
        state: errState,
        prompt: "hi",
        model: "gemini-4-hydrogen",
        handshakeDelayMs: 0,
        pollConnectTimeoutMs: 200,
      });
      await expect(pollErrGen.next()).rejects.toThrow("poll socket refused");

      // 3. POST count=0 retries once on ECONNRESET & long-poll reconnects with AID=3 until complete
      resetAccountStatesForTests();
      const okState = getOrCreateAccountState(
        "conn-reconn",
        "__Secure-1PSID=psid_reconn; SAPISID=sapi_reconn; __Secure-1PSIDTS=sidts_reconn"
      );
      okState.snlm0e = "AJv_ok";
      okState.serverToken = "CAMS_ok";
      okState.apiKey = "AIza_ok";

      const part1Frame = buildReplyFrameBase64({
        text: "Hello part 1",
        cid: "c_reconn_1",
        complete: false,
      });
      const part2Frame = buildReplyFrameBase64({
        text: "Hello part 1 and part 2!",
        cid: "c_reconn_1",
        complete: true,
      });
      let createCount = 0;
      const pollAids = [];

      setGeminiWebFetchForTests(async (url, opts) => {
        const sUrl = String(url);
        if (sUrl.includes("processSession") && opts?.method === "POST" && opts?.body === "count=0") {
          createCount += 1;
          if (createCount === 1) {
            const e = new Error("read ECONNRESET");
            e.code = "ECONNRESET";
            throw e;
          }
          return new Response(`[[0,["c","sid_reconn"]]]`, {
            status: 200,
            headers: { "x-http-session-id": "gs_reconn" },
          });
        }
        if (sUrl.includes("processSession") && opts?.method === "GET") {
          const parsedUrl = new URL(sUrl);
          const aid = parsedUrl.searchParams.get("AID");
          pollAids.push(aid);
          if (pollAids.length === 1) {
            return new Response(`[[1,["noop"]],[3,["${part1Frame}"]]]`, { status: 200 });
          }
          return new Response(`[[4,["${part2Frame}"]]]`, { status: 200 });
        }
        return new Response(`[[1,["noop"]]]`, { status: 200 });
      });

      const collectedSnapshots = [];
      for await (const ev of runProcessSessionTurn({
        state: okState,
        prompt: "Long response",
        model: "gemini-4-hydrogen",
        handshakeDelayMs: 0,
        turnSettleMs: 0,
        pollConnectTimeoutMs: 500,
        maxPollReconnects: 3,
      })) {
        if (ev.type === "snapshot") collectedSnapshots.push(ev.snapshot);
      }

      expect(createCount).toBe(2);
      expect(pollAids).toEqual(["0", "3"]);
      expect(collectedSnapshots).toEqual(["Hello part 1", "Hello part 1 and part 2!"]);
    });

    it("preserves metadata on SIDCC rotation, keeps rotatedCookies in getOrCreateAccountState, and computes non-repeating deltas", async () => {
      resetAccountStatesForTests();
      const st = getOrCreateAccountState(
        "conn-rot-meta",
        "__Secure-1PSID=psid_rot; SAPISID=sapi_rot; __Secure-1PSIDTS=sidts_init"
      );
      st.metadataFetchedAt = 123456;
      st.modelsFetchedAt = 123456;

      // Routine SIDCC rotation does NOT wipe metadataFetchedAt/modelsFetchedAt
      const sidccHeaders = new Headers();
      sidccHeaders.append("set-cookie", "SIDCC=new_sidcc_val; Path=/; Secure");
      await applyResponseSetCookies(st, sidccHeaders);
      expect(st.cookieMap.get("SIDCC")).toBe("new_sidcc_val");
      expect(st.metadataFetchedAt).toBe(123456);
      expect(st.modelsFetchedAt).toBe(123456);

      // Calling getOrCreateAccountState with old cookie string preserves rotated SIDCC
      const merged = getOrCreateAccountState(
        "conn-rot-meta",
        "__Secure-1PSID=psid_rot; SAPISID=sapi_rot; __Secure-1PSIDTS=sidts_init"
      );
      expect(merged.cookieMap.get("SIDCC")).toBe("new_sidcc_val");

      // Changing __Secure-1PSIDTS invalidates metadata cache
      const psidtsHeaders = new Headers();
      psidtsHeaders.append("set-cookie", "__Secure-1PSIDTS=sidts_rotated_2; Path=/; Secure");
      await applyResponseSetCookies(merged, psidtsHeaders);
      expect(merged.cookieMap.get("__Secure-1PSIDTS")).toBe("sidts_rotated_2");
      expect(merged.metadataFetchedAt).toBe(0);
      expect(merged.modelsFetchedAt).toBe(0);

      // computeGeminiStreamDelta handles append, start normalization, and shortening without full replay
      expect(computeGeminiStreamDelta("", "Hello")).toBe("Hello");
      expect(computeGeminiStreamDelta("Hello ", "Hello world")).toBe("world");
      expect(
        computeGeminiStreamDelta(
          "1. Here is your detailed explanation",
          "Here is your detailed explanation and next step"
        )
      ).toBe(" and next step");
      expect(computeGeminiStreamDelta("Hello world!", "Hello world")).toBe("");
      const noReplay = computeGeminiStreamDelta("Completely old intro", "New shorter");
      expect(noReplay).toBe("");
      const newGrow = computeGeminiStreamDelta("Alpha beta", "Completely new gamma");
      expect(newGrow).not.toContain("Completely");
    });

    it("streams early 200 keepalive for hasTools+stream, safely handles plain-text cancel(), and falls back to full on 1167/1016/504", async () => {
      resetAccountStatesForTests();
      resetSessionStoreForTests();
      const executor = new GeminiWebExecutor();

      // 1. hasTools + stream returns HTTP 200 immediately with keepalive while response finishes asynchronously
      let pollGateResolve;
      const pollGate = new Promise((r) => {
        pollGateResolve = r;
      });
      const firstThoughtFrame = buildReplyFrameBase64({
        text: null,
        thought: "Analyzing tool call...",
        cid: "c_tool_stream",
        complete: false,
      });
      const finalToolFrame = buildReplyFrameBase64({
        text: '<tool>{"name":"ping_tool","arguments":{"ok":true}}</tool>',
        cid: "c_tool_stream",
        complete: true,
      });

      setGeminiWebFetchForTests(async (url, opts) => {
        const sUrl = String(url);
        if (sUrl.includes("/app")) {
          return new Response(buildAppPageHtml({ snlm0e: "AJv_tool" }), { status: 200 });
        }
        if (sUrl.includes("rpcids=otAQ7b")) {
          return new Response(buildOtAQ7bResponse(ACCOUNT_STATUS_AVAILABLE), { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST" && opts?.body === "count=0") {
          return new Response(`[[0,["c","sid_tool_s"]]]`, {
            status: 200,
            headers: { "x-http-session-id": "gs_tool_s" },
          });
        }
        if (sUrl.includes("processSession") && opts?.method === "GET") {
          const stream = new ReadableStream({
            async start(ctrl) {
              const enc = new TextEncoder();
              ctrl.enqueue(enc.encode(`[[1,["${firstThoughtFrame}"]]]`));
              await pollGate;
              ctrl.enqueue(enc.encode(`[[2,["${finalToolFrame}"]]]`));
              ctrl.close();
            },
          });
          return new Response(stream, { status: 200 });
        }
        return new Response(`[[1,["noop"]]]`, { status: 200 });
      });

      const toolStreamPromise = executor.execute({
        model: "gemini-4-hydrogen",
        body: {
          model: "gemini-4-hydrogen",
          stream: true,
          _keepaliveIntervalMs: 25,
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
          _pollConnectTimeoutMs: 500,
          tools: [{ type: "function", function: { name: "ping_tool", parameters: {} } }],
          messages: [{ role: "user", content: "Run ping tool" }],
        },
        stream: true,
        credentials: {
          connectionId: "conn-tool-ka",
          apiKey: "__Secure-1PSID=psid_tk; SAPISID=sapi_tk; __Secure-1PSIDTS=sidts_tk",
        },
      });

      const toolExecRes = await toolStreamPromise;
      expect(toolExecRes.response.status).toBe(200);
      expect(toolExecRes.response.headers.get("content-type")).toContain("text/event-stream");

      const reader = toolExecRes.response.body.getReader();
      const decoder = new TextDecoder();
      let sseOutput = "";
      // Read keepalive before releasing pollGate
      const firstRead = await reader.read();
      sseOutput += decoder.decode(firstRead.value, { stream: true });
      await new Promise((r) => setTimeout(r, 40));
      pollGateResolve();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseOutput += decoder.decode(value, { stream: true });
      }
      expect(sseOutput).toContain(": gemini-keepalive");
      expect(sseOutput).toContain('"ping_tool"');
      expect(sseOutput).toContain("data: [DONE]");

      // 2. Plain-text cancel() while keepalive is running does not throw Controller closed
      let hangPollRelease;
      const hangPollGate = new Promise((r) => {
        hangPollRelease = r;
      });
      setGeminiWebFetchForTests(async (url, opts) => {
        const sUrl = String(url);
        if (sUrl.includes("/app")) {
          return new Response(buildAppPageHtml({ snlm0e: "AJv_cancel" }), { status: 200 });
        }
        if (sUrl.includes("rpcids=otAQ7b")) {
          return new Response(buildOtAQ7bResponse(ACCOUNT_STATUS_AVAILABLE), { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST" && opts?.body === "count=0") {
          return new Response(`[[0,["c","sid_cancel"]]]`, {
            status: 200,
            headers: { "x-http-session-id": "gs_cancel" },
          });
        }
        if (sUrl.includes("processSession") && opts?.method === "GET") {
          const stream = new ReadableStream({
            async start(ctrl) {
              const enc = new TextEncoder();
              ctrl.enqueue(enc.encode(`[[1,["${buildReplyFrameBase64({ text: "Start ", cid: "c_cancel", complete: false })}"]]]`));
              await hangPollGate;
              ctrl.close();
            },
          });
          return new Response(stream, { status: 200 });
        }
        return new Response(`[[1,["noop"]]]`, { status: 200 });
      });

      const cancelExecRes = await executor.execute({
        model: "gemini-4-hydrogen",
        body: {
          model: "gemini-4-hydrogen",
          stream: true,
          _keepaliveIntervalMs: 20,
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
          _pollConnectTimeoutMs: 500,
          messages: [{ role: "user", content: "Cancel me mid stream" }],
        },
        stream: true,
        credentials: {
          connectionId: "conn-cancel-ka",
          apiKey: "__Secure-1PSID=psid_ck; SAPISID=sapi_ck; __Secure-1PSIDTS=sidts_ck",
        },
      });
      const cancelReader = cancelExecRes.response.body.getReader();
      await cancelReader.read();
      await expect(cancelReader.cancel("client closed")).resolves.toBeUndefined();
      hangPollRelease();

      // 3. Delta-sync falls back to full when AID stream hits 1167 before first token
      resetSessionStoreForTests();
      const sKey = "gemini-web:sess_1167_fb";
      const msgs = [
        { role: "user", content: "First message" },
        { role: "assistant", content: "First reply" },
        { role: "user", content: "Second message" },
      ];
      saveConversationState(sKey, {
        connectionId: "conn-1167",
        cid: "c_stale_1167",
        rid: "r_1167",
        rcid: "rc_1167",
        model: "gemini-4-hydrogen",
        turnIndex: 1,
        sentNonSystemCount: 1,
        sentNonSystemHash: "dummy",
      });

      let createIdx = 0;
      const seenPrompts = [];
      setGeminiWebFetchForTests(async (url, opts) => {
        const sUrl = String(url);
        if (sUrl.includes("/app")) {
          return new Response(buildAppPageHtml({ snlm0e: "AJv_1167" }), { status: 200 });
        }
        if (sUrl.includes("rpcids=otAQ7b")) {
          return new Response(buildOtAQ7bResponse(ACCOUNT_STATUS_AVAILABLE), { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST" && opts?.body === "count=0") {
          createIdx += 1;
          return new Response(`[[0,["c","sid_1167_${createIdx}"]]]`, {
            status: 200,
            headers: { "x-http-session-id": `gs_1167_${createIdx}` },
          });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST" && sUrl.includes("AID=2")) {
          seenPrompts.push(Buffer.from(opts.body).toString("utf8"));
          return new Response(`[[1,["noop"]]]`, { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "GET") {
          if (createIdx <= 1) {
            return new Response(`[[1,["er",null,null,null,null,1167]]]`, { status: 200 });
          }
          const okFrame = buildReplyFrameBase64({
            text: "Recovered full response!",
            cid: "c_fresh_1167",
            complete: true,
          });
          return new Response(`[[1,["${okFrame}"]]]`, { status: 200 });
        }
        return new Response(`[[1,["noop"]]]`, { status: 200 });
      });

      const fbRes = await executor.execute({
        model: "gemini-4-hydrogen",
        body: {
          model: "gemini-4-hydrogen",
          stream: false,
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
          _pollConnectTimeoutMs: 500,
          messages: msgs,
        },
        stream: false,
        sessionKey: sKey,
        credentials: {
          connectionId: "conn-1167",
          apiKey: "__Secure-1PSID=psid_1167; SAPISID=sapi_1167; __Secure-1PSIDTS=sidts_1167",
        },
      });
      const fbJson = await fbRes.response.json();
      expect(fbRes.response.headers.get("x-9router-gemini-session-mode")).toBe("full");
      expect(fbJson.choices[0].message.content).toBe("Recovered full response!");
      expect(seenPrompts.length).toBe(2);
      const decodedFullPrompt = Buffer.from(
        new URLSearchParams(seenPrompts[1]).get("req0___data__") || "",
        "base64"
      ).toString("utf8");
      expect(decodedFullPrompt).toContain("First message");

      // 4. __sm__ BardErrorInfo TOS_NOT_ACCEPTED (1040) surfaces explicit 403 error instead of opaque 502
      resetAccountStatesForTests();
      const tosState = getOrCreateAccountState(
        "conn-tos-1040",
        "__Secure-1PSID=psid_tos; SAPISID=sapi_tos; __Secure-1PSIDTS=sidts_tos"
      );
      tosState.snlm0e = "AJv_tos";
      tosState.serverToken = "CAMS_tos";
      tosState.apiKey = "AIza_tos";

      setGeminiWebFetchForTests(async (url, opts) => {
        const sUrl = String(url);
        if (sUrl.includes("processSession") && opts?.method === "POST" && opts?.body === "count=0") {
          return new Response(`[[0,["c","sid_tos"]]]`, {
            status: 200,
            headers: { "x-http-session-id": "gs_tos" },
          });
        }
        if (sUrl.includes("processSession") && opts?.method === "GET") {
          const tosJson = JSON.stringify([
            [
              3,
              {
                __sm__: {
                  status: [
                    [
                      {
                        error: {
                          code: 400,
                          details: [
                            {
                              "@type": "type.googleapis.com/assistant.boq.bard.application.BardErrorInfo",
                              code: "TOS_NOT_ACCEPTED",
                              userVisibleErrorMessage:
                                "Review the updated Terms of Service to keep using Gemini. (1040)",
                            },
                          ],
                          status: "FAILED_PRECONDITION",
                        },
                      },
                    ],
                  ],
                },
              },
            ],
            [4, ["close"]],
          ]);
          return new Response(`${tosJson.length}\n${tosJson}`, { status: 200 });
        }
        return new Response(`[[1,["noop"]]]`, { status: 200 });
      });

      const tosGen = runProcessSessionTurn({
        state: tosState,
        prompt: "hi",
        model: "gemini-4-hydrogen",
        handshakeDelayMs: 0,
        turnSettleMs: 0,
        pollConnectTimeoutMs: 500,
      });
      await expect(tosGen.next()).rejects.toMatchObject({
        status: 403,
        geminiErrorCode: 1040,
      });
    });

    it("fast-falls back to full on pre-content 504 in delta mode and retries 1x on fresh channel in full mode", async () => {
      resetAccountStatesForTests();
      resetSessionStoreForTests();
      const executor = new GeminiWebExecutor();

      // 1. Delta mode: run Turn 1 cleanly, then Turn 2 stalls past _firstResponseTimeoutMs -> fast-falls back immediately to full (no redundant 25s same-cid retry) and records delta timeout
      const deltaKey = "gemini-web:sess_delta_504_keep";
      let deltaGetCalls = 0;
      const seenAid2Bodies = [];
      let releaseHangingPoll = () => {};
      setGeminiWebFetchForTests(async (url, opts) => {
        const sUrl = String(url);
        if (sUrl.includes("/app")) {
          return new Response(buildAppPageHtml({ snlm0e: "AJv_d504" }), { status: 200 });
        }
        if (sUrl.includes("rpcids=otAQ7b")) {
          return new Response(buildOtAQ7bResponse(ACCOUNT_STATUS_AVAILABLE), { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST" && opts?.body === "count=0") {
          return new Response(`[[0,["c","sid_d504_${deltaGetCalls}"]]]`, {
            status: 200,
            headers: { "x-http-session-id": `gs_d504_${deltaGetCalls}` },
          });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST" && sUrl.includes("AID=2")) {
          seenAid2Bodies.push(
            Buffer.from(new URLSearchParams(String(opts.body)).get("req0___data__") || "", "base64").toString("utf8")
          );
          return new Response(`[[1,["noop"]]]`, { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "GET") {
          deltaGetCalls += 1;
          if (deltaGetCalls === 1) {
            const t1Frame = buildReplyFrameBase64({
              text: "Reply 1",
              cid: "c_keep_delta_504",
              rid: "r_keep_1",
              rcid: "rc_keep_1",
              complete: true,
            });
            return new Response(`[[1,["${t1Frame}"]]]`, { status: 200 });
          }
          if (deltaGetCalls === 2) {
            return new Response(
              new ReadableStream({
                start(ctrl) {
                  const closeNow = () => {
                    try { ctrl.close(); } catch {}
                  };
                  opts?.signal?.addEventListener?.("abort", closeNow, { once: true });
                  releaseHangingPoll = closeNow;
                },
              }),
              { status: 200 }
            );
          }
          const okFrame = buildReplyFrameBase64({
            text: "Recovered via immediate full fallback!",
            cid: "c_fresh_after_delta_504",
            rid: "r_fresh_2",
            rcid: "rc_fresh_2",
            complete: true,
          });
          return new Response(`[[1,["${okFrame}"]]]`, { status: 200 });
        }
        return new Response(`[[1,["noop"]]]`, { status: 200 });
      });

      const creds504 = {
        connectionId: "conn-delta-504",
        apiKey: "__Secure-1PSID=psid_d504; SAPISID=sapi_d504; __Secure-1PSIDTS=sidts_d504",
      };
      const t1Res = await executor.execute({
        model: "gemini-4-hydrogen",
        sessionKey: deltaKey,
        stream: false,
        credentials: creds504,
        body: {
          model: "gemini-4-hydrogen",
          stream: false,
          _firstResponseTimeoutMs: 500,
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
          _pollConnectTimeoutMs: 200,
          messages: [{ role: "user", content: "Turn 1" }],
        },
      });
      await t1Res.response.json();

      const deltaRes = await executor.execute({
        model: "gemini-4-hydrogen",
        sessionKey: deltaKey,
        stream: false,
        credentials: creds504,
        body: {
          model: "gemini-4-hydrogen",
          stream: false,
          _firstResponseTimeoutMs: 35,
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
          _pollConnectTimeoutMs: 200,
          messages: [
            { role: "user", content: "Turn 1" },
            { role: "assistant", content: "Reply 1" },
            { role: "user", content: "Turn 2" },
          ],
        },
      });
      releaseHangingPoll();
      const deltaJson = await deltaRes.response.json();
      expect(deltaRes.response.headers.get("x-9router-gemini-session-mode")).toBe("full");
      expect(deltaRes.response.headers.get("x-9router-gemini-cid")).toBe("c_fresh_after_delta_504".slice(0, 20));
      expect(deltaJson.choices[0].message.content).toBe("Recovered via immediate full fallback!");
      expect(seenAid2Bodies).toHaveLength(3);
      expect(seenAid2Bodies[1]).toContain("c_keep_delta_504");
      expect(seenAid2Bodies[2]).not.toContain("c_keep_delta_504");
      const accState = getOrCreateAccountState(creds504.connectionId, creds504.apiKey);
      expect(accState.consecutiveDeltaTimeouts).toBe(1);

      // 2. Full mode: pre-content 504 retries 1x on a fresh WebChannel
      resetAccountStatesForTests();
      resetSessionStoreForTests();
      let fullGetCalls = 0;
      let releaseFullHang = () => {};
      setGeminiWebFetchForTests(async (url, opts) => {
        const sUrl = String(url);
        if (sUrl.includes("/app")) {
          return new Response(buildAppPageHtml({ snlm0e: "AJv_f504" }), { status: 200 });
        }
        if (sUrl.includes("rpcids=otAQ7b")) {
          return new Response(buildOtAQ7bResponse(ACCOUNT_STATUS_AVAILABLE), { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST" && opts?.body === "count=0") {
          return new Response(`[[0,["c","sid_f504_${fullGetCalls}"]]]`, {
            status: 200,
            headers: { "x-http-session-id": `gs_f504_${fullGetCalls}` },
          });
        }
        if (sUrl.includes("processSession") && opts?.method === "GET") {
          fullGetCalls += 1;
          if (fullGetCalls === 1) {
            return new Response(
              new ReadableStream({
                start(ctrl) {
                  const closeNow = () => {
                    try { ctrl.close(); } catch {}
                  };
                  opts?.signal?.addEventListener?.("abort", closeNow, { once: true });
                  releaseFullHang = closeNow;
                },
              }),
              { status: 200 }
            );
          }
          const okFrame = buildReplyFrameBase64({
            text: "Recovered full after 504!",
            cid: "c_fresh_full_504",
            complete: true,
          });
          return new Response(`[[1,["${okFrame}"]]]`, { status: 200 });
        }
        return new Response(`[[1,["noop"]]]`, { status: 200 });
      });

      const fullRes = await executor.execute({
        model: "gemini-4-hydrogen",
        stream: false,
        credentials: {
          connectionId: "conn-full-504",
          apiKey: "__Secure-1PSID=psid_f504; SAPISID=sapi_f504; __Secure-1PSIDTS=sidts_f504",
        },
        body: {
          model: "gemini-4-hydrogen",
          stream: false,
          _firstResponseTimeoutMs: 35,
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
          _pollConnectTimeoutMs: 200,
          messages: [{ role: "user", content: "Hello fresh full retry" }],
        },
      });
      releaseFullHang();
      const fullJson = await fullRes.response.json();
      expect(fullGetCalls).toBe(2);
      expect(fullJson.choices[0].message.content).toBe("Recovered full after 504!");

      // 3. Mid-thought idle guard (`thoughtIdleTimeoutMs`) & pre-text mid-stream SSE retry
      resetAccountStatesForTests();
      resetSessionStoreForTests();
      let thoughtCalls = 0;
      setGeminiWebFetchForTests(async (url, opts) => {
        const sUrl = String(url);
        if (sUrl.includes("/app")) {
          return new Response(buildAppPageHtml({ snlm0e: "AJv_t504" }), { status: 200 });
        }
        if (sUrl.includes("rpcids=otAQ7b")) {
          return new Response(buildOtAQ7bResponse(ACCOUNT_STATUS_AVAILABLE), { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST" && opts?.body === "count=0") {
          return new Response(`[[0,["c","sid_t504_${thoughtCalls}"]]]`, {
            status: 200,
            headers: { "x-http-session-id": `gs_t504_${thoughtCalls}` },
          });
        }
        if (sUrl.includes("processSession") && opts?.method === "GET") {
          thoughtCalls += 1;
          if (thoughtCalls === 1) {
            return new Response(
              new ReadableStream({
                start(ctrl) {
                  const tFrame = buildReplyFrameBase64({
                    text: null,
                    thought: "Initial thought...",
                    cid: "c_thought_stall",
                    complete: false,
                  });
                  ctrl.enqueue(new TextEncoder().encode(`[[1,["${tFrame}"]]]`));
                  opts?.signal?.addEventListener?.(
                    "abort",
                    () => {
                      try { ctrl.close(); } catch {}
                    },
                    { once: true }
                  );
                },
              }),
              { status: 200 }
            );
          }
          const okFrame = buildReplyFrameBase64({
            text: "Answer after mid-thought recovery!",
            thought: "Fresh thought",
            cid: "c_thought_rec",
            complete: true,
          });
          return new Response(`[[1,["${okFrame}"]]]`, { status: 200 });
        }
        return new Response(`[[1,["noop"]]]`, { status: 200 });
      });

      const midStreamRes = await executor.execute({
        model: "gemini-4-hydrogen-high",
        stream: true,
        credentials: {
          connectionId: "conn-thought-504",
          apiKey: "__Secure-1PSID=psid_t504; SAPISID=sapi_t504; __Secure-1PSIDTS=sidts_t504",
        },
        body: {
          model: "gemini-4-hydrogen-high",
          stream: true,
          _firstResponseTimeoutMs: 500,
          _thoughtIdleTimeoutMs: 45,
          _keepaliveIntervalMs: 20,
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
          _pollConnectTimeoutMs: 200,
          messages: [{ role: "user", content: "Think then recover mid-stream" }],
        },
      });
      const sseText = await midStreamRes.response.text();
      expect(thoughtCalls).toBe(2);
      expect(sseText).toContain("Answer after mid-thought recovery!");
      expect(sseText).toContain("data: [DONE]");
    });

    it("cancels unread stream + calls dispatcher.destroy() cleanly in bounded time without 300s hang", async () => {
      // 1. closeIsolatedResponse destroys dispatcher (instead of close()) and bounds hanging teardown
      const destroyFn = vi.fn(async () => {});
      const closeFn = vi.fn(async () => {});
      const cancelFn = vi.fn(async () => {});
      const mockResp = {
        body: { cancel: cancelFn },
        _isolatedDispatcher: { destroy: destroyFn, close: closeFn },
      };
      await closeIsolatedResponse(mockResp);
      expect(cancelFn).toHaveBeenCalledTimes(1);
      expect(destroyFn).toHaveBeenCalledTimes(1);
      expect(closeFn).not.toHaveBeenCalled();
      expect(mockResp._isolatedDispatcher).toBeUndefined();

      // Hanging destroy() / cancel() still resolves strictly within timeoutMs
      const start = Date.now();
      await closeIsolatedResponse(
        {
          body: { cancel: () => new Promise(() => {}) },
          _isolatedDispatcher: { destroy: () => new Promise(() => {}) },
        },
        { timeoutMs: 40 }
      );
      expect(Date.now() - start).toBeLessThan(350);

      // 2. runProcessSessionTurn long-poll GET held open indefinitely past firstResponseTimeoutMs -> 504 fast & destroys isolated dispatcher
      resetAccountStatesForTests();
      const creds = {
        connectionId: "conn-teardown",
        apiKey: "__Secure-1PSID=psid_td; SAPISID=sapi_td; __Secure-1PSIDTS=sidts_td",
      };
      const st = getOrCreateAccountState(creds.connectionId, creds.apiKey);
      st.snlm0e = "AJv_td";
      st.serverToken = "CAMS_td";
      st.apiKey = "AIza_td";

      const pollDestroySpy = vi.fn(async () => {});
      const pollNeverCloseTrap = vi.fn(() => new Promise(() => {}));
      let resolveStalledRead = null;
      const readerCancelSpy = vi.fn(async () => {
        if (resolveStalledRead) {
          resolveStalledRead({ done: true, value: undefined });
          resolveStalledRead = null;
        }
      });
      let pollSeq = 0;

      setGeminiWebFetchForTests(async (url, opts) => {
        const sUrl = String(url);
        if (sUrl.includes("processSession") && opts?.method === "POST" && opts?.body === "count=0") {
          return new Response(`[[0,["c","sid_td"]]]`, {
            status: 200,
            headers: { "x-http-session-id": "gs_td" },
          });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST") {
          return new Response(`[[1,["noop"]]]`, { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "GET") {
          pollSeq += 1;
          const resObj = {
            status: 200,
            ok: true,
            headers: new Headers(),
            _isolatedDispatcher: { destroy: pollDestroySpy, close: pollNeverCloseTrap },
            body: {
              getReader: () => ({
                read: () =>
                  new Promise((resolve) => {
                    resolveStalledRead = resolve;
                  }),
                cancel: readerCancelSpy,
                releaseLock: () => {},
              }),
            },
          };
          return resObj;
        }
        return new Response(`[[1,["noop"]]]`, { status: 200 });
      });

      const startedAt = Date.now();
      const consumeHungTurn = async () => {
        for await (const ev of runProcessSessionTurn({
          state: st,
          prompt: "Hold poll open",
          model: "gemini-4-hydrogen",
          firstResponseTimeoutMs: 50,
          pollConnectTimeoutMs: 100,
          handshakeDelayMs: 0,
          turnSettleMs: 0,
        })) {
          void ev;
        }
      };

      await expect(consumeHungTurn()).rejects.toMatchObject({ status: 504 });
      expect(Date.now() - startedAt).toBeLessThan(800);
      expect(pollSeq).toBe(1);
      expect(pollDestroySpy).toHaveBeenCalled();
      expect(pollNeverCloseTrap).not.toHaveBeenCalled();
      expect(readerCancelSpy).toHaveBeenCalled();
    });

    it("activates per-account delta circuit breaker after 2 timeouts, bypasses delta cleanly, and repairs via one-shot full when cooled down", async () => {
      resetAccountStatesForTests();
      resetSessionStoreForTests();
      const executor = new GeminiWebExecutor();

      const creds = {
        connectionId: "conn-cb",
        apiKey: "__Secure-1PSID=psid_cb; SAPISID=sapi_cb; __Secure-1PSIDTS=sidts_cb",
      };
      const st = getOrCreateAccountState(creds.connectionId, creds.apiKey);
      expect(isDeltaCooldownActive(st)).toBe(false);

      // 1st delta 504 -> threshold not reached yet
      const r1 = recordDeltaTimeout(st, 1_000_000);
      expect(r1.consecutiveDeltaTimeouts).toBe(1);
      expect(isDeltaCooldownActive(st, 1_000_000)).toBe(false);

      // 2nd delta 504 -> circuit breaker opens for DELTA_COOLDOWN_MS (10m)
      const r2 = recordDeltaTimeout(st, 1_000_100);
      expect(r2.consecutiveDeltaTimeouts).toBe(DELTA_TIMEOUT_THRESHOLD);
      expect(isDeltaCooldownActive(st, 1_000_200)).toBe(true);
      expect(isDeltaCooldownActive(st, 1_000_100 + DELTA_COOLDOWN_MS + 1)).toBe(false);

      recordDeltaSuccess(st);
      expect(isDeltaCooldownActive(st, 1_000_200)).toBe(false);
      expect(st.consecutiveDeltaTimeouts).toBe(0);

      // Seed active session + drive 2 real consecutive delta 504s -> 3rd turn bypasses delta at 0ms
      const sessKey = "gemini-web:sess_cb_live";
      let turnCall = 0;
      const aid2Cids = [];
      setGeminiWebFetchForTests(async (url, opts) => {
        const sUrl = String(url);
        if (sUrl.includes("/app")) {
          return new Response(buildAppPageHtml({ snlm0e: "AJv_cb" }), { status: 200 });
        }
        if (sUrl.includes("rpcids=otAQ7b")) {
          return new Response(buildOtAQ7bResponse(ACCOUNT_STATUS_AVAILABLE), { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST" && opts?.body === "count=0") {
          return new Response(`[[0,["c","sid_cb_${turnCall}"]]]`, {
            status: 200,
            headers: { "x-http-session-id": `gs_cb_${turnCall}` },
          });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST" && sUrl.includes("AID=2")) {
          const decoded = Buffer.from(
            new URLSearchParams(String(opts.body)).get("req0___data__") || "",
            "base64"
          ).toString("utf8");
          const m = /\bc_[a-z0-9_]+\b/i.exec(decoded);
          aid2Cids.push(m ? m[0] : null);
          return new Response(`[[1,["noop"]]]`, { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "GET") {
          turnCall += 1;
          // Call 1 (T1 full), Call 3 (T2 fallback full), Call 5 (T3 fallback full), Call 6 (T4 bypassed delta -> full directly)
          if (turnCall === 2 || turnCall === 4) {
            return new Response(
              new ReadableStream({
                start(ctrl) {
                  opts?.signal?.addEventListener?.("abort", () => {
                    try { ctrl.close(); } catch {}
                  });
                },
              }),
              { status: 200 }
            );
          }
          const cidName = `c_full_${turnCall}`;
          const frame = buildReplyFrameBase64({
            text: `Full answer #${turnCall}`,
            cid: cidName,
            rid: `r_${turnCall}`,
            rcid: `rc_${turnCall}`,
            complete: true,
          });
          return new Response(`[[1,["${frame}"]]]`, { status: 200 });
        }
        return new Response(`[[1,["noop"]]]`, { status: 200 });
      });

      const baseOpts = {
        model: "gemini-4-hydrogen",
        sessionKey: sessKey,
        stream: false,
        credentials: creds,
      };
      const execBody = (msgs, firstMs = 40) => ({
        model: "gemini-4-hydrogen",
        stream: false,
        _firstResponseTimeoutMs: firstMs,
        _handshakeDelayMs: 0,
        _turnSettleMs: 0,
        _pollConnectTimeoutMs: 200,
        messages: msgs,
      });

      // Turn 1: establishes saved cid `c_full_1`
      await (await executor.execute({ ...baseOpts, body: execBody([{ role: "user", content: "M1" }], 500) })).response.json();
      // Turn 2: tries delta (`c_full_1`), 504s -> falls back to `c_full_3` (`consecutiveDeltaTimeouts = 1`)
      const m2 = [
        { role: "user", content: "M1" },
        { role: "assistant", content: "Full answer #1" },
        { role: "user", content: "M2" },
      ];
      await (await executor.execute({ ...baseOpts, body: execBody(m2, 40) })).response.json();
      expect(st.consecutiveDeltaTimeouts).toBe(1);

      // Turn 3: tries delta (`c_full_3`), 504s -> falls back to `c_full_5` (`consecutiveDeltaTimeouts = 2`, cooldown ACTIVE!)
      const m3 = [...m2, { role: "assistant", content: "Full answer #3" }, { role: "user", content: "M3" }];
      await (await executor.execute({ ...baseOpts, body: execBody(m3, 40) })).response.json();
      expect(st.consecutiveDeltaTimeouts).toBe(2);
      expect(isDeltaCooldownActive(st)).toBe(true);

      // Turn 4: MUST bypass delta completely (0ms stall -> single full call directly!)
      const aid2BeforeT4 = aid2Cids.length;
      const m4 = [...m3, { role: "assistant", content: "Full answer #5" }, { role: "user", content: "M4" }];
      const t4Res = await executor.execute({ ...baseOpts, body: execBody(m4, 40) });
      await t4Res.response.json();
      expect(t4Res.response.headers.get("x-9router-gemini-session-mode")).toBe("full");
      expect(aid2Cids.slice(aid2BeforeT4)).toEqual([null]);

      // Tool auto-repair under active cooldown sends conversation=null (one-shot full) instead of stalled delta
      const repairAid2Cids = [];
      let repairSeq = 0;
      let capturedNonce = "";
      setGeminiWebFetchForTests(async (url, opts) => {
        const sUrl = String(url);
        if (sUrl.includes("/app")) {
          return new Response(buildAppPageHtml({ snlm0e: "AJv_cb" }), { status: 200 });
        }
        if (sUrl.includes("rpcids=otAQ7b")) {
          return new Response(buildOtAQ7bResponse(ACCOUNT_STATUS_AVAILABLE), { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST" && opts?.body === "count=0") {
          return new Response(`[[0,["c","sid_rep_${repairSeq}"]]]`, {
            status: 200,
            headers: { "x-http-session-id": `gs_rep_${repairSeq}` },
          });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST" && sUrl.includes("AID=2")) {
          const decoded = Buffer.from(
            new URLSearchParams(String(opts.body)).get("req0___data__") || "",
            "base64"
          ).toString("utf8");
          const mCid = /\bc_rep_[a-z0-9_]+\b/i.exec(decoded);
          repairAid2Cids.push(mCid ? mCid[0] : null);
          const mNonce = /"_nonce":\s*"([^"]+)"/.exec(decoded);
          if (mNonce) capturedNonce = mNonce[1];
          return new Response(`[[1,["noop"]]]`, { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "GET") {
          repairSeq += 1;
          const reply =
            repairSeq === 1
              ? `<tool>{"name":"write","arguments":{"path":"x.txt","content":"broken`
              : `<tool>{"name":"write","arguments":{"path":"x.txt","content":"ok"},"_nonce":"${capturedNonce}"}</tool>`;
          const frame = buildReplyFrameBase64({
            text: reply,
            cid: `c_rep_${repairSeq}`,
            rid: `r_rep_${repairSeq}`,
            rcid: `rc_rep_${repairSeq}`,
            complete: true,
          });
          return new Response(`[[1,["${frame}"]]]`, { status: 200 });
        }
        return new Response(`[[1,["noop"]]]`, { status: 200 });
      });

      const repRes = await executor.execute({
        model: "gemini-4-hydrogen",
        stream: false,
        credentials: creds,
        body: {
          model: "gemini-4-hydrogen",
          stream: false,
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
          _pollConnectTimeoutMs: 200,
          tools: [
            {
              type: "function",
              function: {
                name: "write",
                parameters: { type: "object", required: ["path", "content"], properties: { path: { type: "string" }, content: { type: "string" } } },
              },
            },
          ],
          messages: [{ role: "user", content: "Write x.txt" }],
        },
      });
      const repJson = await repRes.response.json();
      expect(repRes.response.headers.get("x-9router-gemini-tool-repaired")).toBe("1");
      expect(repJson.choices[0].finish_reason).toBe("tool_calls");
      // Repair ran with conversation=null (did NOT pass c_rep_1)
      expect(repairAid2Cids).toEqual([null, null]);
    });
  });

  describe("16. Safety filter mid-stream separation & session anti-amnesia", () => {
    it("emits safety_blocked event and inserts \\n\\n separator when Gemini safety filter interrupts mid-sentence or replaces snapshot", async () => {
      const creds = {
        connectionId: "conn-safety-stream",
        apiKey: "__Secure-1PSID=psid_saf; SAPISID=sapi_saf; __Secure-1PSIDTS=sidts_saf",
      };
      const accountState = getOrCreateAccountState(creds.connectionId, creds.apiKey);

      let pollHit = 0;
      setGeminiWebFetchForTests(async (url, opts) => {
        const sUrl = String(url);
        if (sUrl.includes("/app")) return new Response(buildAppPageHtml({ snlm0e: "AJv_saf" }), { status: 200 });
        if (sUrl.includes("rpcids=otAQ7b")) {
          return new Response(buildOtAQ7bResponse(ACCOUNT_STATUS_AVAILABLE), { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST" && opts?.body === "count=0") {
          return new Response('[[0,["c","sid_saf"]]]', {
            status: 200,
            headers: { "x-http-session-id": "gs_saf" },
          });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST") {
          return new Response(`[[1,["noop"]]]`, { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "GET") {
          pollHit += 1;
          const f1 = buildReplyFrameBase64({
            text: "User-Agent: Mozilla/5.0 (Windows NT 10",
            cid: "c_saf_stream",
            rid: "r_saf_1",
            rcid: "rc_saf_1",
            complete: false,
          });
          // Second frame shrinks snapshot completely to Google's safety message
          const f2 = buildReplyFrameBase64({
            text: "This request was blocked by Gemini's filters.",
            cid: "c_saf_stream",
            rid: "r_saf_1",
            rcid: "rc_saf_1",
            complete: true,
          });
          return new Response(wrapWireFrames(pollHit === 1 ? [f1, f2] : []), { status: 200 });
        }
        return new Response(`[[1,["noop"]]]`, { status: 200 });
      });

      await ensureAccountReady(accountState);

      const events = [];
      for await (const ev of runGeminiWebChatTurn({
        state: accountState,
        prompt: "Write HTTP helper",
        model: "gemini-4-hydrogen",
        handshakeDelayMs: 0,
        turnSettleMs: 0,
        pollConnectTimeoutMs: 200,
      })) {
        events.push(ev);
      }

      const safetyEvents = events.filter((e) => e.type === "safety_blocked");
      expect(safetyEvents).toHaveLength(1);
      expect(safetyEvents[0].notice).toBe("This request was blocked by Gemini's filters.");

      const fullOut = events
        .filter((e) => e.type === "text")
        .map((e) => e.delta)
        .join("");
      expect(fullOut).toBe(
        "User-Agent: Mozilla/5.0 (Windows NT 10\n\nThis request was blocked by Gemini's filters."
      );
    });

    it("skips Auto-Repair, clears poisoned cid from sessionStore, and forces full handoff on next turn after mid-turn safety block", async () => {
      const creds = {
        connectionId: "conn-safety-amnesia",
        apiKey: "__Secure-1PSID=psid_am; SAPISID=sapi_am; __Secure-1PSIDTS=sidts_am",
        providerSpecificData: { historyCleanup: "auto" },
      };
      const executor = new GeminiWebExecutor();

      let turnCounter = 0;
      let capturedNonce = "";
      let resolveAid2 = null;
      let aid2Promise = null;
      const aid2Cids = [];
      const aid2Prompts = [];
      const deletedCids = [];

      setGeminiWebFetchForTests(async (url, opts) => {
        const sUrl = String(url);
        if (sUrl.includes("/app")) return new Response(buildAppPageHtml({ snlm0e: "AJv_am" }), { status: 200 });
        if (sUrl.includes("rpcids=otAQ7b")) {
          return new Response(buildOtAQ7bResponse(ACCOUNT_STATUS_AVAILABLE), { status: 200 });
        }
        if (sUrl.includes("rpcids=GzXR5e")) {
          const rawFreq = decodeURIComponent(String(opts?.body || ""));
          const cidMatch = /\bc_safety_[a-z0-9_]+\b/i.exec(rawFreq);
          if (cidMatch) deletedCids.push(cidMatch[0]);
          return new Response(`)]}'\n\n[["wrb.fr","GzXR5e","[]"]]`, { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST" && opts?.body === "count=0") {
          aid2Promise = new Promise((resolve) => {
            resolveAid2 = resolve;
          });
          return new Response(`[[0,["c","sid_am_${turnCounter}"]]]`, {
            status: 200,
            headers: { "x-http-session-id": `gs_am_${turnCounter}` },
          });
        }
        if (sUrl.includes("processSession") && opts?.method === "POST" && sUrl.includes("AID=2")) {
          const decoded = Buffer.from(
            new URLSearchParams(String(opts.body)).get("req0___data__") || "",
            "base64"
          ).toString("utf8");
          const mCid = /\bc_safety_[a-z0-9_]+\b/i.exec(decoded);
          aid2Cids.push(mCid ? mCid[0] : null);
          aid2Prompts.push(decoded);
          const mNonce = /"_nonce":\s*"([^"]+)"/.exec(decoded);
          if (mNonce) capturedNonce = mNonce[1];
          resolveAid2?.();
          return new Response(`[[1,["noop"]]]`, { status: 200 });
        }
        if (sUrl.includes("processSession") && opts?.method === "GET") {
          if (aid2Promise) await aid2Promise;
          turnCounter += 1;
          if (turnCounter === 1) {
            const payload =
              `<tool>{"name":"write","arguments":{"path":"LoginDemo.csproj","content":"<Project/>"},"_nonce":"${capturedNonce}"}</tool>` +
              `<tool>{"name":"write","arguments":{"path":"Services\\\\HttpSessionBase.cs","content":"Mozilla/5.0 (Windows NT 10This request was blocked by Gemini's filters.`;
            const f1 = buildReplyFrameBase64({
              text: payload,
              cid: "c_safety_1",
              rid: "r_safety_1",
              rcid: "rc_safety_1",
              complete: true,
            });
            return new Response(wrapWireFrames([f1]), { status: 200 });
          }
          const okFollowUp = `<tool>{"name":"write","arguments":{"path":"Services\\\\HttpSessionBase.cs","content":"public class HttpSessionBase {}"},"_nonce":"${capturedNonce}"}</tool>`;
          const f2 = buildReplyFrameBase64({
            text: okFollowUp,
            cid: "c_safety_2",
            rid: "r_safety_2",
            rcid: "rc_safety_2",
            complete: true,
          });
          return new Response(wrapWireFrames([f2]), { status: 200 });
        }
        return new Response(`[[1,["noop"]]]`, { status: 200 });
      });

      const tools = [
        {
          type: "function",
          function: {
            name: "write",
            parameters: {
              type: "object",
              required: ["path", "content"],
              properties: { path: { type: "string" }, content: { type: "string" } },
            },
          },
        },
      ];
      const originalUserTask = "Code project hoan chinh C# HttpClient login LoginDemo";

      const t1 = await executor.execute({
        model: "gemini-4-hydrogen",
        stream: false,
        credentials: creds,
        explicitSessionId: "sess-safety-amnesia",
        body: {
          model: "gemini-4-hydrogen",
          stream: false,
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
          _pollConnectTimeoutMs: 200,
          tools,
          messages: [{ role: "user", content: originalUserTask }],
        },
      });

      const t1Json = await t1.response.json();
      expect(t1Json.choices[0].finish_reason).toBe("tool_calls");
      expect(t1Json.choices[0].message.tool_calls).toHaveLength(1);
      expect(t1Json.choices[0].message.content).toContain("This request was blocked by Gemini's filters.");
      expect(t1Json.choices[0].message.content).not.toContain("<tool");
      expect(t1Json.choices[0].message.content).not.toContain("HttpSessionBase.cs");

      // Auto-Repair MUST be skipped on safety_blocked -> still only 1 AID=2 call!
      expect(aid2Cids).toEqual([null]);

      // Poisoned cid c_safety_1 MUST NOT be persisted into sessionStore!
      expect(getConversationState("sess-safety-amnesia", creds.connectionId, "gemini-4-hydrogen")).toBeNull();
      // Wait cleanly for fire-and-forget cleanup (resolves localDb proxy lookup + GzXR5e)
      for (let i = 0; i < 40 && !deletedCids.includes("c_safety_1"); i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(deletedCids).toContain("c_safety_1");

      // Turn 2 sends tool result -> MUST run `full` handoff with originalUserTask instead of empty delta!
      const t2 = await executor.execute({
        model: "gemini-4-hydrogen",
        stream: false,
        credentials: creds,
        explicitSessionId: "sess-safety-amnesia",
        body: {
          model: "gemini-4-hydrogen",
          stream: false,
          _handshakeDelayMs: 0,
          _turnSettleMs: 0,
          _pollConnectTimeoutMs: 200,
          tools,
          messages: [
            { role: "user", content: originalUserTask },
            t1Json.choices[0].message,
            {
              role: "tool",
              tool_call_id: t1Json.choices[0].message.tool_calls[0].id,
              content: "Wrote LoginDemo.csproj cleanly.",
            },
          ],
        },
      });

      expect(t2.response.status).toBe(200);
      expect(t2.response.headers.get("x-9router-gemini-session-mode")).toBe("full");
      expect(aid2Cids).toEqual([null, null]);
      expect(aid2Prompts[1]).toContain(originalUserTask);
    });
  });
});
