import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __seedBrowserContextForTest,
  getBrowserPoolMetrics,
  getBrowserPoolStatus,
  pinBrowserContext,
  releaseBrowserContext,
  shutdownPool,
  touchBrowserContext,
} from "open-sse/services/browserPool.js";

describe("browserPool active operations pinning & touch keepalive", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await shutdownPool("test-setup");
  });

  afterEach(async () => {
    vi.useRealTimers();
    await shutdownPool("test-teardown");
  });

  it("prevents idle-timeout and context TTL eviction while pinned, then shuts down after unpin", async () => {
    const mockContext = { close: vi.fn(async () => {}) };
    const mockBrowser = { isConnected: () => true, close: vi.fn(async () => {}) };
    const poolKey = "headless:muse-web:pin-test";

    __seedBrowserContextForTest(poolKey, mockContext, { browser: mockBrowser });
    expect(getBrowserPoolStatus().contexts).toBe(1);

    const unpin = pinBrowserContext(poolKey);

    // Advance past 5m idle-timeout AND 10m+ TTL eviction multiple times.
    for (let minute = 0; minute < 12; minute += 1) {
      await vi.advanceTimersByTimeAsync(60 * 1000);
      expect(mockContext.close).not.toHaveBeenCalled();
      expect(getBrowserPoolStatus().contexts).toBe(1);
    }
    expect(getBrowserPoolMetrics().metrics.contextsEvicted).toBe(0);

    // Idempotent unpin starts the fresh idle countdown.
    unpin();
    unpin();
    expect(mockContext.close).not.toHaveBeenCalled();

    // Wait out idle-timeout (5m) -> pool shuts down cleanly.
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);
    expect(mockContext.close).toHaveBeenCalledTimes(1);
    expect(getBrowserPoolStatus().contexts).toBe(0);
    expect(getBrowserPoolMetrics().metrics.lastShutdownReason).toBe("idle-timeout");
  });

  it("returns false from touchBrowserContext when context is missing or browser disconnected", async () => {
    expect(touchBrowserContext("headless:missing-key")).toBe(false);

    let connected = true;
    const mockContext = { close: vi.fn(async () => {}) };
    const mockBrowser = { isConnected: () => connected, close: vi.fn(async () => {}) };
    const poolKey = "headless:muse-web:touch-test";

    __seedBrowserContextForTest(poolKey, mockContext, { browser: mockBrowser });
    expect(touchBrowserContext(poolKey)).toBe(true);
    expect(touchBrowserContext("muse-web:touch-test")).toBe(true);

    connected = false;
    expect(touchBrowserContext(poolKey)).toBe(false);
  });

  it("bounds hanging context.close() and browser.close() in releaseBrowserContext and shutdownPool", async () => {
    const neverCloseContext = { close: vi.fn(() => new Promise(() => {})) };
    const neverCloseBrowser = { isConnected: () => true, close: vi.fn(() => new Promise(() => {})) };
    const poolKey = "headless:muse-web:hang-close";

    __seedBrowserContextForTest(poolKey, neverCloseContext, { browser: neverCloseBrowser });
    expect(getBrowserPoolStatus().contexts).toBe(1);

    let done = false;
    const relPromise = releaseBrowserContext(poolKey).then(() => {
      done = true;
    });
    expect(done).toBe(false);

    // Advance past 5s close timeout for releaseBrowserContext + shutdownPool browser.close()
    await vi.advanceTimersByTimeAsync(11000);
    await relPromise;
    expect(done).toBe(true);
    expect(neverCloseContext.close).toHaveBeenCalledTimes(1);
    expect(neverCloseBrowser.close).toHaveBeenCalledTimes(1);
    expect(getBrowserPoolStatus().contexts).toBe(0);
  });
});
