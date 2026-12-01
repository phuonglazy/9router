import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  deriveFirstTurnSessionKey,
  getConversationState,
  getPinnedConnectionId,
  isMultiTurnBody,
  resetSessionStoreForTests,
  saveConversationState,
} from "../../open-sse/executors/gemini-web/sessionStore.js";
import {
  getPinnedMuseConnectionId,
  resetMuseSessionStoreForTests,
  saveMuseConversationState,
} from "../../open-sse/executors/muse-web/sessionStore.js";

const mockConnections = [];
let mockSettings = {};

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async ({ provider, isActive } = {}) => {
    return mockConnections
      .filter((c) => (!provider || c.provider === provider) && (isActive === undefined || c.isActive === isActive))
      .sort((a, b) => (a.priority || 999) - (b.priority || 999));
  }),
  updateProviderConnection: vi.fn(async (id, patch) => {
    const target = mockConnections.find((c) => c.id === id);
    if (target) {
      Object.assign(target, patch);
    }
    return target;
  }),
  getSettings: vi.fn(async () => mockSettings),
  getProxyPools: vi.fn(async () => []),
  validateApiKey: vi.fn(async () => true),
}));

vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({
    connectionProxyEnabled: false,
    connectionProxyUrl: "",
    connectionNoProxy: "",
    proxyPoolId: null,
    vercelRelayUrl: "",
    strictProxy: false,
  })),
  pickProxyPoolId: vi.fn(() => null),
}));

import { getProviderCredentials } from "../../src/sse/services/auth.js";

describe("Round Robin Account Rotation & Gemini Web Session Affinity Pinning", () => {
  beforeEach(() => {
    mockConnections.length = 0;
    mockSettings = {};
    resetSessionStoreForTests();
    resetMuseSessionStoreForTests();
  });

  describe("1. Round Robin Rotation in getProviderCredentials (auth.js)", () => {
    it("rotates strictly across 2 accounts (A -> B -> A -> B -> A -> B) with stickyRoundRobinLimit=1 even within the same millisecond", async () => {
      mockConnections.push(
        {
          id: "acc-1",
          provider: "gemini-web",
          name: "Account 1",
          priority: 1,
          isActive: true,
          lastUsedAt: "2026-11-28T12:00:00.000Z",
          consecutiveUseCount: 1,
        },
        {
          id: "acc-2",
          provider: "gemini-web",
          name: "Account 2",
          priority: 2,
          isActive: true,
          lastUsedAt: "2026-11-28T12:00:00.000Z", // Identical starting timestamp!
          consecutiveUseCount: 1,
        }
      );
      mockSettings = {
        providerStrategies: {
          "gemini-web": {
            fallbackStrategy: "round-robin",
            stickyRoundRobinLimit: 1,
          },
        },
      };

      const picked = [];
      for (let i = 0; i < 6; i += 1) {
        const creds = await getProviderCredentials("gemini-web", null, "gemini-4-hydrogen");
        picked.push(creds.connectionId);
      }

      // First pick is acc-1 (current); since currentCount (1) >= stickyLimit (1), it immediately excludes acc-1 -> picks acc-2, then alternates!
      expect(picked).toEqual(["acc-2", "acc-1", "acc-2", "acc-1", "acc-2", "acc-1"]);
    });

    it("rotates strictly across 3 fresh accounts (A -> B -> C -> A -> B -> C) with stickyRoundRobinLimit=1", async () => {
      mockConnections.push(
        { id: "acc-A", provider: "gemini-web", name: "A", priority: 1, isActive: true, lastUsedAt: null },
        { id: "acc-B", provider: "gemini-web", name: "B", priority: 2, isActive: true, lastUsedAt: null },
        { id: "acc-C", provider: "gemini-web", name: "C", priority: 3, isActive: true, lastUsedAt: null }
      );
      mockSettings = {
        providerStrategies: {
          "gemini-web": {
            fallbackStrategy: "round-robin",
            stickyRoundRobinLimit: 1,
          },
        },
      };

      const picked = [];
      for (let i = 0; i < 6; i += 1) {
        const creds = await getProviderCredentials("gemini-web", null, "gemini-4-hydrogen");
        picked.push(creds.connectionId);
      }

      expect(picked).toEqual(["acc-A", "acc-B", "acc-C", "acc-A", "acc-B", "acc-C"]);
    });

    it("respects stickyRoundRobinLimit=2 across 2 accounts (A -> A -> B -> B -> A -> A)", async () => {
      mockConnections.push(
        { id: "acc-A", provider: "gemini-web", name: "A", priority: 1, isActive: true, lastUsedAt: null },
        { id: "acc-B", provider: "gemini-web", name: "B", priority: 2, isActive: true, lastUsedAt: null }
      );
      mockSettings = {
        providerStrategies: {
          "gemini-web": {
            fallbackStrategy: "round-robin",
            stickyRoundRobinLimit: 2,
          },
        },
      };

      const picked = [];
      for (let i = 0; i < 6; i += 1) {
        const creds = await getProviderCredentials("gemini-web", null, "gemini-4-hydrogen");
        picked.push(creds.connectionId);
      }

      expect(picked).toEqual(["acc-A", "acc-A", "acc-B", "acc-B", "acc-A", "acc-A"]);
    });

    it("ignores softPreferredConnectionId when strategy is round-robin AND sessionSticky=false, but honors hard preferredConnectionId and fill-first", async () => {
      mockConnections.push(
        { id: "acc-A", provider: "gemini-web", name: "A", priority: 1, isActive: true, lastUsedAt: null },
        { id: "acc-B", provider: "gemini-web", name: "B", priority: 2, isActive: true, lastUsedAt: null }
      );
      mockSettings = {
        providerStrategies: {
          "gemini-web": {
            fallbackStrategy: "round-robin",
            stickyRoundRobinLimit: 1,
            sessionSticky: false,
          },
        },
      };

      // 1. When Keep Session is OFF (sessionSticky: false), softPreferredConnectionId="acc-A" rotates A -> B -> A
      const r1 = await getProviderCredentials("gemini-web", null, "gemini-4-hydrogen", {
        softPreferredConnectionId: "acc-A",
      });
      const r2 = await getProviderCredentials("gemini-web", null, "gemini-4-hydrogen", {
        softPreferredConnectionId: "acc-A",
      });
      const r3 = await getProviderCredentials("gemini-web", null, "gemini-4-hydrogen", {
        softPreferredConnectionId: "acc-A",
      });
      expect([r1.connectionId, r2.connectionId, r3.connectionId]).toEqual([
        "acc-A",
        "acc-B",
        "acc-A",
      ]);

      // 2. Hard preferredConnectionId (from explicit x-connection-id header) still pins deterministically
      const hardPinned = await getProviderCredentials("gemini-web", null, "gemini-4-hydrogen", {
        preferredConnectionId: "acc-A",
      });
      expect(hardPinned.connectionId).toBe("acc-A");

      // 3. In fill-first mode, softPreferredConnectionId pins to acc-B for session continuity
      mockSettings = {
        providerStrategies: {
          "gemini-web": {
            fallbackStrategy: "fill-first",
          },
        },
      };
      const fillFirstPinned = await getProviderCredentials("gemini-web", null, "gemini-4-hydrogen", {
        softPreferredConnectionId: "acc-B",
      });
      expect(fillFirstPinned.connectionId).toBe("acc-B");
    });

    it("enables sessionSticky=true by default for gemini-web in round-robin: rotates new chats A -> B -> A, sticks ongoing follow-ups to acc-A, and auto-failovers to acc-B when acc-A is excluded", async () => {
      mockConnections.push(
        { id: "acc-A", provider: "gemini-web", name: "A", priority: 1, isActive: true, lastUsedAt: null },
        { id: "acc-B", provider: "gemini-web", name: "B", priority: 2, isActive: true, lastUsedAt: null }
      );
      mockSettings = {
        providerStrategies: {
          "gemini-web": {
            fallbackStrategy: "round-robin",
            stickyRoundRobinLimit: 1,
            // sessionSticky omitted -> defaults to true for gemini-web
          },
        },
      };

      // 1. Fresh chats (softPreferredConnectionId: null) strictly rotate A -> B -> A
      const fresh1 = await getProviderCredentials("gemini-web", null, "gemini-4-neon", {
        softPreferredConnectionId: null,
      });
      const fresh2 = await getProviderCredentials("gemini-web", null, "gemini-4-neon", {
        softPreferredConnectionId: null,
      });
      const fresh3 = await getProviderCredentials("gemini-web", null, "gemini-4-neon", {
        softPreferredConnectionId: null,
      });
      expect([fresh1.connectionId, fresh2.connectionId, fresh3.connectionId]).toEqual([
        "acc-A",
        "acc-B",
        "acc-A",
      ]);

      // 2. Ongoing multi-turn follow-ups (softPreferredConnectionId: "acc-A") stick to acc-A for Delta-Sync
      const follow1 = await getProviderCredentials("gemini-web", null, "gemini-4-neon", {
        softPreferredConnectionId: "acc-A",
      });
      const follow2 = await getProviderCredentials("gemini-web", null, "gemini-4-neon", {
        softPreferredConnectionId: "acc-A",
      });
      expect([follow1.connectionId, follow2.connectionId]).toEqual(["acc-A", "acc-A"]);

      // 3. When acc-A hits 429/1095 and is added to excludeConnectionIds, seamlessly fail over to acc-B!
      const failover = await getProviderCredentials(
        "gemini-web",
        new Set(["acc-A"]),
        "gemini-4-neon",
        { softPreferredConnectionId: "acc-A" }
      );
      expect(failover.connectionId).toBe("acc-B");
    });
  });

  describe("2. Single-Turn vs Multi-Turn Session Affinity (sessionStore.js)", () => {
    it("does NOT pin single-turn fresh requests by first-turn prompt hash, while preserving multi-turn fallback lookup", () => {
      const turn1Body = {
        messages: [{ role: "user", content: "Hello! Introduce yourself briefly in 2 sentences." }],
      };
      expect(isMultiTurnBody(turn1Body)).toBe(false);

      // Simulate Turn 1 saving state without explicit x-session-id header
      saveConversationState(null, {
        connectionId: "acc-1",
        cid: "c_turn1",
        rid: "r_turn1",
        rcid: "rc_turn1",
        model: "gemini-4-hydrogen",
        turnIndex: 1,
        fallbackBody: turn1Body,
      });

      // Another brand-new 1-turn request with the exact same prompt and no sessionId MUST NOT be pinned!
      expect(getPinnedConnectionId(null, turn1Body)).toBeNull();
      expect(
        getConversationState(null, "acc-1", "gemini-4-hydrogen", turn1Body)
      ).toBeNull();

      // A genuine Turn 2 follow-up carrying the conversation history DOES match the first-turn hash!
      const turn2Body = {
        messages: [
          { role: "user", content: "Hello! Introduce yourself briefly in 2 sentences." },
          { role: "assistant", content: "I am Gemini, a large language model trained by Google." },
          { role: "user", content: "Now answer in Vietnamese." },
        ],
      };
      expect(isMultiTurnBody(turn2Body)).toBe(true);
      expect(deriveFirstTurnSessionKey(turn2Body)).toBe(deriveFirstTurnSessionKey(turn1Body));
      expect(getPinnedConnectionId(null, turn2Body)).toBe("acc-1");
      expect(
        getConversationState(null, "acc-1", "gemini-4-hydrogen", turn2Body)
      ).toMatchObject({
        cid: "c_turn1",
        rid: "r_turn1",
        rcid: "rc_turn1",
      });
    });

    it("enables sessionSticky=true by default for muse-web in round-robin and auto-failovers when pinned account is excluded", async () => {
      mockConnections.push(
        { id: "muse-A", provider: "muse-web", name: "Muse A", priority: 1, isActive: true, lastUsedAt: null },
        { id: "muse-B", provider: "muse-web", name: "Muse B", priority: 2, isActive: true, lastUsedAt: null }
      );
      mockSettings = {
        providerStrategies: {
          "muse-web": {
            fallbackStrategy: "round-robin",
            stickyRoundRobinLimit: 1,
          },
        },
      };

      const fresh1 = await getProviderCredentials("muse-web", null, "muse-chat", {
        softPreferredConnectionId: null,
      });
      const fresh2 = await getProviderCredentials("muse-web", null, "muse-chat", {
        softPreferredConnectionId: null,
      });
      expect([fresh1.connectionId, fresh2.connectionId]).toEqual(["muse-A", "muse-B"]);

      saveMuseConversationState("sess-muse-1", {
        connectionId: "muse-A",
        threadUrl: "https://muse.ai/thread/t_sticky_1",
        turnIndex: 1,
      });
      const pinnedId = getPinnedMuseConnectionId("sess-muse-1");
      expect(pinnedId).toBe("muse-A");

      const stickyPick = await getProviderCredentials("muse-web", null, "muse-chat", {
        softPreferredConnectionId: pinnedId,
      });
      expect(stickyPick.connectionId).toBe("muse-A");

      const failoverPick = await getProviderCredentials(
        "muse-web",
        new Set(["muse-A"]),
        "muse-chat",
        { softPreferredConnectionId: pinnedId }
      );
      expect(failoverPick.connectionId).toBe("muse-B");
    });
  });
});
