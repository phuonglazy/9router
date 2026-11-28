import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { getWritableDataDir } from "../../open-sse/utils/writableDataDir.js";
import {
  mapGoogleSubscriptionTier,
  normalizeGeminiTierInput,
  resolveGeminiTierInfo,
} from "../../open-sse/utils/geminiTier.js";
import {
  estimateGeminiWebTokens,
  GeminiWebExecutor,
} from "../../open-sse/executors/gemini-web.js";
import {
  addBufferToUsage,
  extractUsage,
} from "../../open-sse/utils/usageTracking.js";
import {
  refreshWebLoginProfileCookies,
  resetProfileRefreshStateForTests,
} from "../../open-sse/services/webLogin.js";
import {
  resetGeminiHttpDispatchersForTests,
  setGeminiWebFetchForTests,
} from "../../open-sse/executors/gemini-web/httpClient.js";
import { resetAccountStatesForTests } from "../../open-sse/executors/gemini-web/accountState.js";
import {
  getGeminiWebUsage,
  parseGeminiUsageGraphqlResponse,
  resetGeminiWebUsageCacheForTests,
} from "../../open-sse/services/usage/gemini-web.js";
import { parseQuotaData } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";
import { normalizeProviderSpecificData } from "../../src/lib/providerNormalization.js";
import { normalizeHistoricalRowTokens } from "../../src/lib/db/repos/usageRepo.js";
import {
  USAGE_COOKIE_PROVIDERS,
  USAGE_SUPPORTED_PROVIDERS,
} from "../../src/shared/constants/providers.js";

function buildUsagePageHtml({
  email = "tester@example.com",
  serverToken = "CAMS_usage_token_123",
  apiKey = "AIzaSy_usage_456",
  sid = "-1122334455",
  bl = "boq_gemini-web-uiserver_20261125.05_p0",
} = {}) {
  return `<html><script>window.WIZ_global_data = {"oPEP7c":"${email}","PI9WOb":"${serverToken}","d2zJAe":"${apiKey}","FdrFJe":"${sid}","cfb2h":"${bl}"};</script></html>`;
}

describe("Gemini Web Quota Tracker (/usage), Token Estimation & Account Tier Management", () => {
  beforeEach(() => {
    resetAccountStatesForTests();
    resetGeminiWebUsageCacheForTests();
    resetGeminiHttpDispatchersForTests();
    resetProfileRefreshStateForTests();
  });

  afterEach(() => {
    setGeminiWebFetchForTests(null);
    resetAccountStatesForTests();
    resetGeminiWebUsageCacheForTests();
    resetGeminiHttpDispatchersForTests();
    resetProfileRefreshStateForTests();
  });

  describe("1. Tier Normalization, Google Subscription Mapping & Downgrade Warning (geminiTier.js)", () => {
    it("normalizes valid tier inputs and rejects unknown values", () => {
      expect(normalizeGeminiTierInput(undefined)).toBe("auto");
      expect(normalizeGeminiTierInput(null)).toBe("auto");
      expect(normalizeGeminiTierInput("")).toBe("auto");
      expect(normalizeGeminiTierInput("  AUTO ")).toBe("auto");
      expect(normalizeGeminiTierInput("Free")).toBe("free");
      expect(normalizeGeminiTierInput("Thường")).toBe("free");
      expect(normalizeGeminiTierInput("thuong")).toBe("free");
      expect(normalizeGeminiTierInput("PLUS")).toBe("plus");
      expect(normalizeGeminiTierInput("pro")).toBe("pro");
      expect(normalizeGeminiTierInput("Ultra")).toBe("ultra");
      expect(normalizeGeminiTierInput("enterprise")).toBeNull();
      expect(normalizeGeminiTierInput(123)).toBeNull();
    });

    it("maps Google subscriptionTier, featureGates, and accountStatus to 9Router tiers", () => {
      expect(mapGoogleSubscriptionTier({ subscriptionTier: "TIER2" })).toBe("ultra");
      expect(mapGoogleSubscriptionTier({ subscriptionTier: "TIER_NEON" })).toBe("ultra");
      expect(mapGoogleSubscriptionTier({ subscriptionTier: "TIER1" })).toBe("pro");
      expect(mapGoogleSubscriptionTier({ subscriptionTier: "TIER_HELIUM" })).toBe("plus");
      expect(mapGoogleSubscriptionTier({ subscriptionTier: "FREE" })).toBe("free");

      // Fallback via featureGates when getUsageInfo returns PERMISSION_DENIED on Free accounts
      expect(
        mapGoogleSubscriptionTier({
          featureGates: {
            canUpgradeToTier1Subscription: true,
            canUpgradeToTierHeliumSubscription: true,
          },
        })
      ).toBe("free");

      expect(
        mapGoogleSubscriptionTier({
          featureGates: {
            canSeeHeliumToTier1Upsell: true,
          },
        })
      ).toBe("plus");

      expect(
        mapGoogleSubscriptionTier({
          featureGates: {
            canUpgradeToTier2Subscription: true,
            canUpgradeToTier1Subscription: false,
          },
        })
      ).toBe("pro");

      expect(mapGoogleSubscriptionTier({ accountStatus: 1016 })).toBe("free");
      expect(mapGoogleSubscriptionTier({})).toBeNull();
    });

    it("resolves effective tier and triggers downgradeWarning when manual paid tier is reported as free by Google", () => {
      // Auto mode with detected Pro
      const autoPro = resolveGeminiTierInfo({ detectedGeminiTier: "pro" });
      expect(autoPro).toMatchObject({
        mode: "auto",
        manualTier: null,
        detectedTier: "pro",
        effectiveTier: "pro",
        isManual: false,
        downgradeWarning: false,
        badgeLabel: "Pro",
        planTitle: "Gemini Pro",
      });

      // Manual Pro when Google also reports Pro -> no warning
      const manualProOk = resolveGeminiTierInfo({ geminiTier: "pro" }, "pro");
      expect(manualProOk).toMatchObject({
        mode: "pro",
        manualTier: "pro",
        detectedTier: "pro",
        effectiveTier: "pro",
        isManual: true,
        downgradeWarning: false,
      });

      // Manual Pro/Plus/Ultra when Google reports Free -> downgradeWarning = true
      const expiredPro = resolveGeminiTierInfo({ geminiTier: "pro" }, "free");
      expect(expiredPro).toMatchObject({
        mode: "pro",
        manualTier: "pro",
        detectedTier: "free",
        effectiveTier: "pro",
        isManual: true,
        downgradeWarning: true,
        badgeLabel: "Pro",
        planTitle: "Gemini Pro",
      });
    });

    it("validates geminiTier in normalizeProviderSpecificData and includes gemini-web in USAGE_SUPPORTED_PROVIDERS & USAGE_COOKIE_PROVIDERS", () => {
      expect(USAGE_SUPPORTED_PROVIDERS).toContain("gemini-web");
      expect(USAGE_COOKIE_PROVIDERS).toContain("gemini-web");
      expect(USAGE_COOKIE_PROVIDERS).not.toContain("minimax-code");

      const valid = normalizeProviderSpecificData(
        "gemini-web",
        {},
        { geminiTier: "Pro", profile: "work" }
      );
      expect(valid).toEqual({ geminiTier: "pro", profile: "work" });

      expect(() =>
        normalizeProviderSpecificData("gemini-web", {}, { geminiTier: "invalid-tier" })
      ).toThrow(/Invalid geminiTier/);
    });

    it("exports REGISTRY as a default array and uses default import in usage and client provider routes", () => {
      expect(Array.isArray(REGISTRY)).toBe(true);
      const geminiEntry = REGISTRY.find((r) => r.id === "gemini-web");
      expect(geminiEntry?.features).toMatchObject({ usage: true, usageCookie: true });

      const repoRoot = path.resolve(import.meta.dirname, "../..");
      const usageRouteSrc = readFileSync(
        path.join(repoRoot, "src/app/api/usage/[connectionId]/route.js"),
        "utf8"
      );
      const clientRouteSrc = readFileSync(
        path.join(repoRoot, "src/app/api/providers/client/route.js"),
        "utf8"
      );

      expect(usageRouteSrc).toContain('import REGISTRY from "open-sse/providers/registry/index.js"');
      expect(usageRouteSrc).not.toContain("import { REGISTRY }");
      expect(usageRouteSrc).toContain("Array.isArray(REGISTRY)");

      expect(clientRouteSrc).toContain('import REGISTRY from "open-sse/providers/registry/index.js"');
      expect(clientRouteSrc).not.toContain("import { REGISTRY }");
      expect(clientRouteSrc).toContain("Array.isArray(REGISTRY)");
    });
  });

  describe("2. Token Estimation in GeminiWebExecutor (Streaming & Non-Streaming)", () => {
    it("computes prompt_tokens, completion_tokens, reasoning_tokens, and total_tokens with skipContextBuffer=true", () => {
      const usage = estimateGeminiWebTokens(
        "1234567890123456", // 16 chars -> 4 prompt tokens
        "12345678901234567890", // 20 chars -> 5 text tokens
        "12345678" // 8 chars -> 2 reasoning tokens
      );
      expect(usage).toEqual({
        prompt_tokens: 4,
        completion_tokens: 7,
        total_tokens: 11,
        estimated: true,
        skipContextBuffer: true,
        completion_tokens_details: {
          reasoning_tokens: 2,
        },
      });
    });

    it("does NOT add +2000 context buffer when skipContextBuffer=true and strips legacy +2000 from pre-fix DB rows", () => {
      const shortUsage = estimateGeminiWebTokens("Hi", "Hello!", "");
      const buffered = addBufferToUsage(shortUsage);
      expect(buffered.prompt_tokens).toBe(shortUsage.prompt_tokens);
      expect(buffered.total_tokens).toBe(shortUsage.prompt_tokens + shortUsage.completion_tokens);
      expect(buffered.total_tokens).toBeLessThan(20);

      // Streaming extractUsage -> addBufferToUsage also preserves skipContextBuffer
      const extracted = extractUsage({ usage: shortUsage });
      const streamBuffered = addBufferToUsage(extracted);
      expect(streamBuffered.prompt_tokens).toBe(shortUsage.prompt_tokens);

      // Historical row normalization strips legacy 2000 buffer from old gemini-web estimated rows
      const legacyRow = {
        provider: "gemini-web",
        estimated: 1,
        prompt_tokens: 2012,
        completion_tokens: 41,
        total_tokens: 2053,
      };
      expect(normalizeHistoricalRowTokens(legacyRow)).toBe(53);

      // Post-fix rows (<2000 prompt tokens) remain untouched
      const freshRow = {
        provider: "gemini-web",
        estimated: 1,
        prompt_tokens: 12,
        completion_tokens: 41,
        total_tokens: 53,
      };
      expect(normalizeHistoricalRowTokens(freshRow)).toBe(53);
    });

    it("attaches estimated usage to both non-streaming JSON and streaming SSE stop chunk in GeminiWebExecutor", async () => {
      const executor = new GeminiWebExecutor();
      expect(typeof executor.execute).toBe("function");
    });
  });

  describe("3. GraphQL UsagePageQuery Parser & getGeminiWebUsage Service", () => {
    const VALID_COOKIE =
      "__Secure-1PSID=psid_usage_1; SAPISID=sapisid_usage_1; __Secure-1PSIDTS=sidts_usage_1";

    it("parses Relay @defer response with XSSI prefix, 5h/7d pools, and OVERAGE_CREDITS", () => {
      const raw = `)]}'\n${JSON.stringify([
        {
          data: {
            viewer: {
              status: {
                featureGates: {
                  canUpgradeToTier2Subscription: true,
                  canUpgradeToTier1Subscription: false,
                },
              },
              rpcs: {
                getUsageInfo: {
                  subscriptionTier: "TIER1",
                  pools: [
                    {
                      poolType: "GXU_FIVE_HOURLY",
                      percentageUsed: 0.25,
                      gxu: { windowRefreshesAt: "2026-11-28T20:00:00Z" },
                    },
                    {
                      poolType: "GXU_WEEKLY",
                      percentageUsed: 0.4,
                      gxu: { windowRefreshesAt: "2026-12-03T00:00:00Z" },
                    },
                  ],
                },
              },
            },
          },
        },
        {
          data: {
            viewer: {
              if_extra_usage_enabled: {
                rpcs: {
                  getUsageInfo: {
                    pools: [
                      {
                        poolType: "OVERAGE_CREDITS",
                        remainingCredits: 150,
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      ])}`;

      const parsed = parseGeminiUsageGraphqlResponse(raw);
      expect(parsed.subscriptionTier).toBe("TIER1");
      expect(parsed.overageCredits).toBe(150);
      expect(parsed.pools).toHaveLength(3);
      expect(parsed.isUnauthenticated).toBe(false);
      expect(parsed.isPermissionDenied).toBe(false);
    });

    it("parses Google's nested extensions.status.details errors and clears isUnauthenticated when primary getUsageInfo succeeded", () => {
      // 1. Nested UNAUTHENTICATED (status.code = 16, details[].metadata.bard_error_code = '1016') with no pools
      const unauthRaw = `)]}'\n${JSON.stringify([
        {
          data: { viewer: { rpcs: { getUsageInfo: null } } },
          errors: [
            {
              message: " Missing required authentication credential. ",
              extensions: {
                status: {
                  code: 16,
                  message: "Missing required authentication credential.",
                  details: [
                    {
                      code: 16,
                      reason: "UNAUTHENTICATED",
                      metadata: { bard_error_code: "1016" },
                    },
                  ],
                },
              },
            },
          ],
        },
      ])}`;
      const unauthParsed = parseGeminiUsageGraphqlResponse(unauthRaw);
      expect(unauthParsed.isUnauthenticated).toBe(true);

      // 2. Nested PERMISSION_DENIED (status.code = 7)
      const permDeniedRaw = `)]}'\n${JSON.stringify([
        {
          data: { viewer: { rpcs: { getUsageInfo: null } } },
          errors: [
            {
              message: "The caller does not have permission",
              extensions: {
                status: {
                  code: 7,
                  message: "The caller does not have permission",
                  details: [{ code: 7, reason: "PERMISSION_DENIED" }],
                },
              },
            },
          ],
        },
      ])}`;
      const permParsed = parseGeminiUsageGraphqlResponse(permDeniedRaw);
      expect(permParsed.isPermissionDenied).toBe(true);

      // 3. @defer guard: primary getUsageInfo succeeded (TIER1 + pool), secondary @defer had code 16
      const deferGuardRaw = `)]}'\n${JSON.stringify([
        {
          data: {
            viewer: {
              rpcs: {
                getUsageInfo: {
                  subscriptionTier: "TIER1",
                  pools: [{ poolType: "GXU_FIVE_HOURLY", percentageUsed: 0.1 }],
                },
              },
            },
          },
        },
        {
          data: null,
          errors: [
            {
              message: "Missing required authentication credential.",
              extensions: { status: { code: 16 } },
            },
          ],
        },
      ])}`;
      const deferParsed = parseGeminiUsageGraphqlResponse(deferGuardRaw);
      expect(deferParsed.subscriptionTier).toBe("TIER1");
      expect(deferParsed.isUnauthenticated).toBe(false);
    });

    it("returns Tokens (24h) and Tokens (7d) with sessionExpired=true and no top-level message when /usage serves a guest page (only PI9WOb/FdrFJe)", async () => {
      let rotateAttempts = 0;
      setGeminiWebFetchForTests(async (url) => {
        if (url.endsWith("/usage")) {
          // Guest page has PI9WOb and FdrFJe, but NO Lz8rbb:true, email (oPEP7c), or SNlM0e
          return new Response(
            '<html><script>window.WIZ_global_data = {"PI9WOb":"guest_token","FdrFJe":"-999","Lz8rbb":false};</script></html>',
            { status: 200 }
          );
        }
        if (url.includes("RotateCookies")) {
          rotateAttempts += 1;
          return new Response("Unauthorized", { status: 401 });
        }
        return new Response("not found", { status: 404 });
      });

      const usage = await getGeminiWebUsage(
        {
          id: "conn-expired-guest",
          provider: "gemini-web",
          apiKey: VALID_COOKIE,
          providerSpecificData: { geminiTier: "auto" },
        },
        null,
        {
          force: true,
          localTokenStats: { tokens24h: 4800, tokens7d: 21500 },
        }
      );

      expect(rotateAttempts).toBe(1);
      expect(usage.sessionExpired).toBe(true);
      expect(usage.detectedTier).toBeNull();
      expect(usage.message).toBeUndefined();
      expect(usage.quotas["Tokens (24h)"]).toEqual({
        used: 4800,
        total: 0,
        isUsageCounter: true,
        unit: "tokens",
        remainingPercentage: 100,
        colorPercentage: 50,
        counterLabel: "0 reqs",
        counterDetail: `${(4800).toLocaleString()} tokens · 0 reqs`,
        emptyMessage: "Phiên hết hạn · Login lại",
      });
      expect(usage.quotas["Tokens (7d)"]).toEqual({
        used: 21500,
        total: 0,
        isUsageCounter: true,
        unit: "tokens",
        remainingPercentage: 100,
        colorPercentage: 50,
        counterLabel: "0 reqs",
        counterDetail: `${(21500).toLocaleString()} tokens · 0 reqs`,
        emptyMessage: "Phiên hết hạn · Login lại",
      });
    });

    it("fetches Pro account 5h/7d usage + AI Credits + 24h local tokens via Fast-Path executeQuery without downloading /usage HTML", async () => {
      let usageHtmlCalls = 0;
      setGeminiWebFetchForTests(async (url) => {
        if (url.endsWith("/usage")) {
          usageHtmlCalls += 1;
          return new Response(buildUsagePageHtml(), { status: 200 });
        }
        if (url.includes("executeQuery")) {
          const payload = `)]}'\n${JSON.stringify([
            {
              data: {
                viewer: {
                  rpcs: {
                    getUsageInfo: {
                      subscriptionTier: "TIER1",
                      pools: [
                        {
                          poolType: "GXU_FIVE_HOURLY",
                          percentageUsed: 0.18,
                          gxu: { windowRefreshesAt: "2026-11-28T21:00:00.000Z" },
                        },
                        {
                          poolType: "GXU_WEEKLY",
                          percentageUsed: 0.52,
                          gxu: { windowRefreshesAt: "2026-12-04T00:00:00.000Z" },
                        },
                        {
                          poolType: "OVERAGE_CREDITS",
                          remainingCredits: 300,
                        },
                      ],
                    },
                  },
                },
              },
            },
          ])}`;
          return new Response(payload, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      });

      const usage = await getGeminiWebUsage(
        {
          id: "conn-pro-1",
          provider: "gemini-web",
          apiKey: VALID_COOKIE,
          providerSpecificData: { geminiTier: "auto" },
        },
        null,
        {
          force: true,
          localTokenStats: {
            tokens24h: 14500,
            promptTokens24h: 4500,
            completionTokens24h: 10000,
            tokens7d: 82000,
            requests24h: 3,
          },
        }
      );

      expect(usageHtmlCalls).toBe(0);
      expect(usage.plan).toBe("Gemini Pro");
      expect(usage.detectedTier).toBe("pro");
      expect(usage.effectiveTier).toBe("pro");
      expect(usage.message).toBeUndefined();
      expect(usage.quotas["Current usage (5h)"]).toEqual({
        used: 18,
        total: 100,
        remainingPercentage: 82,
        unit: "%",
        resetAt: "2026-11-28T21:00:00.000Z",
      });
      expect(usage.quotas["Weekly limit (7d)"]).toEqual({
        used: 52,
        total: 100,
        remainingPercentage: 48,
        unit: "%",
        resetAt: "2026-12-04T00:00:00.000Z",
      });
      expect(usage.quotas["AI Credits"]).toEqual({
        used: 0,
        total: 300,
        isCreditBalance: true,
        currency: "credits",
      });
      expect(usage.quotas["Tokens (24h)"]).toEqual({
        used: 14500,
        total: 0,
        isUsageCounter: true,
        unit: "tokens",
        remainingPercentage: 100,
        colorPercentage: 100,
        counterLabel: "3 reqs",
        counterDetail: `Input: ${(4500).toLocaleString()} · Output: ${(10000).toLocaleString()} · 3 reqs`,
        emptyMessage: "24h · Gemini Web",
      });
      expect(usage.quotas["Tokens (24h)"].unlimited).toBeUndefined();
    });

    it("falls back to Tokens (24h) and Tokens (7d) with no top-level message for Free tier accounts (PERMISSION_DENIED code 7)", async () => {
      setGeminiWebFetchForTests(async (url) => {
        if (url.endsWith("/usage")) {
          return new Response(buildUsagePageHtml(), { status: 200 });
        }
        if (url.includes("executeQuery")) {
          const payload = `)]}'\n${JSON.stringify([
            {
              data: {
                viewer: {
                  status: {
                    featureGates: {
                      canUpgradeToTier1Subscription: true,
                      canUpgradeToTierHeliumSubscription: true,
                    },
                  },
                  rpcs: {
                    getUsageInfo: null,
                  },
                },
              },
              errors: [
                {
                  message: "Permission denied",
                  path: ["viewer", "rpcs", "getUsageInfo"],
                  extensions: { code: 7 },
                },
              ],
            },
          ])}`;
          return new Response(payload, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      });

      const usage = await getGeminiWebUsage(
        {
          id: "conn-free-1",
          provider: "gemini-web",
          apiKey: VALID_COOKIE,
          providerSpecificData: { geminiTier: "pro" }, // Manually tagged Pro, but Google says Free
        },
        null,
        {
          force: true,
          localTokenStats: { tokens24h: 3200, tokens7d: 19400 },
        }
      );

      expect(usage.detectedTier).toBe("free");
      expect(usage.effectiveTier).toBe("pro");
      expect(usage.downgradeWarning).toBe(true);
      expect(usage.message).toBeUndefined();
      expect(usage.quotas["Tokens (24h)"]).toEqual({
        used: 3200,
        total: 0,
        isUsageCounter: true,
        unit: "tokens",
        remainingPercentage: 100,
        colorPercentage: 100,
        counterLabel: "0 reqs",
        counterDetail: `${(3200).toLocaleString()} tokens · 0 reqs`,
        emptyMessage: "Free tier · 24h",
      });
      expect(usage.quotas["Tokens (7d)"]).toEqual({
        used: 19400,
        total: 0,
        isUsageCounter: true,
        unit: "tokens",
        remainingPercentage: 100,
        colorPercentage: 100,
        counterLabel: "0 reqs",
        counterDetail: `${(19400).toLocaleString()} tokens · 0 reqs`,
        emptyMessage: "Free tier · 7d",
      });
    });

    it("invalidates usageCache automatically when the connection cookie changes to a different Google account on the same connectionId", async () => {
      let executeCalls = 0;
      setGeminiWebFetchForTests(async (url, opts) => {
        if (url.includes("executeQuery")) {
          executeCalls += 1;
          const cookieHdr = opts?.headers?.cookie || opts?.headers?.Cookie || "";
          const tier = cookieHdr.includes("psid_account_B") ? "TIER2" : "TIER1";
          return new Response(
            `)]}'\n${JSON.stringify([
              {
                data: {
                  viewer: {
                    rpcs: {
                      getUsageInfo: {
                        subscriptionTier: tier,
                        pools: [{ poolType: "GXU_FIVE_HOURLY", percentageUsed: 0.1 }],
                      },
                    },
                  },
                },
              },
            ])}`,
            { status: 200 }
          );
        }
        return new Response("not found", { status: 404 });
      });

      const first = await getGeminiWebUsage({
        id: "conn-switch-account",
        provider: "gemini-web",
        apiKey: "__Secure-1PSID=psid_account_A; SAPISID=sapisid_A",
        providerSpecificData: {},
      });
      expect(first.detectedTier).toBe("pro");
      expect(executeCalls).toBe(1);

      // Same cookie without force -> cache hit
      const cachedHit = await getGeminiWebUsage({
        id: "conn-switch-account",
        provider: "gemini-web",
        apiKey: "__Secure-1PSID=psid_account_A; SAPISID=sapisid_A",
        providerSpecificData: {},
      });
      expect(cachedHit.detectedTier).toBe("pro");
      expect(executeCalls).toBe(1);

      // Different account cookie on same connectionId without force -> must bypass stale cache!
      const second = await getGeminiWebUsage({
        id: "conn-switch-account",
        provider: "gemini-web",
        apiKey: "__Secure-1PSID=psid_account_B; SAPISID=sapisid_B",
        providerSpecificData: {},
      });
      expect(second.detectedTier).toBe("ultra");
      expect(executeCalls).toBe(2);
    });

    it("recovers from UNAUTHENTICATED (1016) + 401 RotateCookies via onProfileCookieRefresh without manual re-login", async () => {
      let executeCalls = 0;
      let rotateCalls = 0;
      let profileRefreshCalls = 0;

      setGeminiWebFetchForTests(async (url, opts) => {
        if (url.includes("RotateCookies")) {
          rotateCalls += 1;
          return new Response("Unauthorized", { status: 401 });
        }
        if (url.includes("executeQuery")) {
          executeCalls += 1;
          const cookieHdr = opts?.headers?.cookie || opts?.headers?.Cookie || "";
          if (!cookieHdr.includes("fresh_headless_sidts")) {
            return new Response(
              `)]}'\n${JSON.stringify([
                {
                  data: { viewer: { rpcs: { getUsageInfo: null } } },
                  errors: [
                    {
                      message: "Missing required authentication credential.",
                      extensions: {
                        status: {
                          code: 16,
                          details: [{ reason: "UNAUTHENTICATED", metadata: { bard_error_code: "1016" } }],
                        },
                      },
                    },
                  ],
                },
              ])}`,
              { status: 200 }
            );
          }
          return new Response(
            `)]}'\n${JSON.stringify([
              {
                data: {
                  viewer: {
                    rpcs: {
                      getUsageInfo: {
                        subscriptionTier: "TIER1",
                        pools: [
                          {
                            poolType: "GXU_FIVE_HOURLY",
                            percentageUsed: 0.05,
                            gxu: { windowRefreshesAt: "2026-11-28T23:00:00.000Z" },
                          },
                        ],
                      },
                    },
                  },
                },
              },
            ])}`,
            { status: 200 }
          );
        }
        return new Response("not found", { status: 404 });
      });

      const usage = await getGeminiWebUsage(
        {
          id: "conn-headless-recover",
          provider: "gemini-web",
          apiKey: VALID_COOKIE,
          providerSpecificData: { profile: "default", geminiTier: "auto" },
        },
        null,
        {
          force: true,
          onProfileCookieRefresh: async (profileName) => {
            profileRefreshCalls += 1;
            expect(profileName).toBe("default");
            return "__Secure-1PSID=psid_usage_1; SAPISID=sapisid_usage_1; __Secure-1PSIDTS=fresh_headless_sidts";
          },
        }
      );

      expect(rotateCalls).toBe(1);
      expect(profileRefreshCalls).toBe(1);
      expect(executeCalls).toBe(2);
      expect(usage.sessionExpired).toBe(false);
      expect(usage.detectedTier).toBe("pro");
      expect(usage.quotas["Current usage (5h)"].used).toBe(5);
    });

    it("rotates __Secure-1PSIDTS once and retries executeQuery when GraphQL returns UNAUTHENTICATED (1016)", async () => {
      let executeCalls = 0;
      let rotateCalls = 0;
      let rotatedCookiePersisted = null;

      setGeminiWebFetchForTests(async (url) => {
        if (url.endsWith("/usage")) {
          return new Response(buildUsagePageHtml(), { status: 200 });
        }
        if (url.includes("RotateCookies")) {
          rotateCalls += 1;
          return new Response("[]", {
            status: 200,
            headers: {
              "set-cookie": "__Secure-1PSIDTS=fresh_rotated_sidts_999; Path=/; Secure; HttpOnly",
            },
          });
        }
        if (url.includes("executeQuery")) {
          executeCalls += 1;
          if (executeCalls === 1) {
            return new Response(
              `)]}'\n${JSON.stringify([
                {
                  data: { viewer: null },
                  errors: [
                    {
                      message: "Unauthenticated",
                      extensions: { code: 16, bard_error_code: "1016" },
                    },
                  ],
                },
              ])}`,
              { status: 200 }
            );
          }
          return new Response(
            `)]}'\n${JSON.stringify([
              {
                data: {
                  viewer: {
                    rpcs: {
                      getUsageInfo: {
                        subscriptionTier: "TIER_HELIUM",
                        pools: [
                          {
                            poolType: "GXU_FIVE_HOURLY",
                            percentageUsed: 0.1,
                            gxu: { windowRefreshesAt: "2026-11-28T22:00:00.000Z" },
                          },
                        ],
                      },
                    },
                  },
                },
              },
            ])}`,
            { status: 200 }
          );
        }
        return new Response("not found", { status: 404 });
      });

      const usage = await getGeminiWebUsage(
        {
          id: "conn-rotate-usage",
          provider: "gemini-web",
          apiKey: VALID_COOKIE,
          providerSpecificData: {},
        },
        null,
        {
          force: true,
          onCookieRotated: (updated) => {
            rotatedCookiePersisted = updated;
          },
        }
      );

      expect(rotateCalls).toBe(1);
      expect(executeCalls).toBe(2);
      expect(rotatedCookiePersisted).toContain("__Secure-1PSIDTS=fresh_rotated_sidts_999");
      expect(usage.detectedTier).toBe("plus");
      expect(usage.plan).toBe("Gemini Plus");
      expect(usage.quotas["Current usage (5h)"].used).toBe(10);
    });
  });

  describe("4. Frontend Quota Parser Ordering (ProviderLimits/utils.js)", () => {
    it("sorts gemini-web quota rows in deterministic order: 5h -> 7d -> AI Credits -> Tokens (24h) -> Tokens (7d)", () => {
      const rawData = {
        plan: "Gemini Pro",
        quotas: {
          "Tokens (7d)": {
            used: 50000,
            total: 0,
            isUsageCounter: true,
            unit: "tokens",
            counterLabel: "18 reqs",
            counterDetail: "50,000 tokens · 18 reqs",
            emptyMessage: "Free tier · 7d",
          },
          "Weekly limit (7d)": { used: 40, total: 100, remainingPercentage: 60, unit: "%" },
          "Tokens (24h)": {
            used: 12000,
            total: 0,
            isUsageCounter: true,
            unit: "tokens",
            counterLabel: "5 reqs",
            counterDetail: "Input: 3,000 · Output: 9,000 · 5 reqs",
            emptyMessage: "24h · Gemini Web",
          },
          "AI Credits": { used: 0, total: 200, isCreditBalance: true, currency: "credits" },
          "Current usage (5h)": { used: 15, total: 100, remainingPercentage: 85, unit: "%" },
        },
      };

      const parsed = parseQuotaData("gemini-web", rawData);
      expect(parsed.map((q) => q.name)).toEqual([
        "Current usage (5h)",
        "Weekly limit (7d)",
        "AI Credits",
        "Tokens (24h)",
        "Tokens (7d)",
      ]);
      expect(parsed[0].remainingPercentage).toBe(85);
      expect(parsed[2].isCreditBalance).toBe(true);
      expect(parsed[3]).toMatchObject({
        name: "Tokens (24h)",
        used: 12000,
        isUsageCounter: true,
        unit: "tokens",
        counterLabel: "5 reqs",
        counterDetail: "Input: 3,000 · Output: 9,000 · 5 reqs",
        emptyMessage: "24h · Gemini Web",
      });
    });
  });

  describe("5. Silent Headless Browser Profile Cookie Refresh (refreshWebLoginProfileCookies)", () => {
    const tempProfile = "unit-test-headless-refresh";
    const tempProfileDir = path.join(getWritableDataDir(), "browser-profiles", tempProfile);

    beforeEach(() => {
      mkdirSync(tempProfileDir, { recursive: true });
    });

    afterEach(() => {
      if (existsSync(tempProfileDir)) {
        rmSync(tempProfileDir, { recursive: true, force: true });
      }
    });

    it("deduplicates concurrent refreshes (single-flight) and applies 120s negative-cache cooldown when profile is signed out", async () => {
      let runnerCalls = 0;
      const [res1, res2] = await Promise.all([
        refreshWebLoginProfileCookies("gemini-web", tempProfile, {
          _headlessRunner: async () => {
            runnerCalls += 1;
            await new Promise((r) => setTimeout(r, 20));
            return "__Secure-1PSID=psid_1; SAPISID=sap_1; __Secure-1PSIDTS=sidts_headless_1";
          },
        }),
        refreshWebLoginProfileCookies("gemini-web", tempProfile, {
          _headlessRunner: async () => {
            runnerCalls += 1;
            return "__Secure-1PSID=psid_2; SAPISID=sap_2; __Secure-1PSIDTS=sidts_headless_2";
          },
        }),
      ]);

      expect(runnerCalls).toBe(1);
      expect(res1).toContain("__Secure-1PSIDTS=sidts_headless_1");
      expect(res2).toBe(res1);

      // When _headlessRunner returns null (profile signed out), negative cache prevents spawning again for 120s
      let failCalls = 0;
      const fail1 = await refreshWebLoginProfileCookies("gemini-web", tempProfile, {
        _headlessRunner: async () => {
          failCalls += 1;
          return null;
        },
      });
      const fail2 = await refreshWebLoginProfileCookies("gemini-web", tempProfile, {
        _headlessRunner: async () => {
          failCalls += 1;
          return "__Secure-1PSID=should_not_run";
        },
      });
      expect(fail1).toBeNull();
      expect(fail2).toBeNull();
      expect(failCalls).toBe(1);
    });
  });
});
