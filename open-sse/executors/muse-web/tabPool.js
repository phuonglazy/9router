// Per-account concurrency semaphore + warm idle tab pool for Muse Web (`muse.ai`).
//
// Ported from Muse2Api/BrowserDriver.cs:
// 1. Concurrency = 1 per Muse account (`acquireAccountLease`) so simultaneous requests
//    on the same account never type into or read from the same Hatch textarea/thread.
// 2. Warm idle tab cache (1 warm tab per account, 5m idle TTL with `.unref()`):
//    - Reuses the warm tab in 0ms when already on `targetUrl` (`onThread`).
//    - Navigates directly to a saved `threadUrl` (`openSavedThread`) even after restart.
// 3. Listens to `page.on("response")` for HTTP 429 on `https://muse.ai/api/*`.
// 4. Syncs rotated cookies from `page.context().cookies(["https://muse.ai"])` back via
//    `onCookieRotated` when releasing a healthy tab.

import { createHash } from "node:crypto";
import {
  acquireBrowserContext,
  pinBrowserContext,
  releaseBrowserContext,
  touchBrowserContext,
} from "../../services/browserPool.js";
import { resolveSystemChromeExecutable } from "../browserExecutableCheck.js";
import * as dom from "./dom.js";
import {
  cookieHeaderOf,
  extractMuseSessHash,
  isMuseThreadUrl,
  MuseWebTimeoutError,
  NEW_THREAD_URL,
  renewSession,
  SITE,
  toMuseCookies,
} from "./session.js";

export const WARM_TAB_IDLE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const WARM_SESSION_RENEW_INTERVAL_MS = 4 * 60 * 1000; // 4 minutes
const DEFAULT_NAV_TIMEOUT_MS = 45000;
// A turn may legitimately wait for the previous turn on the same account, but never
// forever: the longest upstream turn is `CHAT_TIMEOUT_MS` (5 min) in muse-web.js.
export const ACCOUNT_LEASE_WAIT_TIMEOUT_MS = 6 * 60 * 1000;
// Hard cap on how long a single lease may be held. Past this the holder is
// considered leaked (aborted client whose stream never cancelled, crashed turn),
// so the lock is reclaimed instead of wedging the account for every later turn.
export const ACCOUNT_LEASE_STALE_MS = 10 * 60 * 1000;
// Bound page.close() so a wedged renderer cannot pin a lease.
const CLOSE_PAGE_TIMEOUT_MS = 10000;
// How long a reused warm tab may spend waiting for its own composer to settle.
export const COMPOSER_IDLE_TIMEOUT_MS = 30000;
export const MUSE_DELTA_STALL_THRESHOLD = 2;
export const MUSE_DELTA_COOLDOWN_MS = 10 * 60 * 1000;

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      signal?.removeEventListener?.("abort", done);
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(done, ms);
    t.unref?.();
    signal?.addEventListener?.("abort", done, { once: true });
  });
}

export function withBoundedTimeout(
  promiseOrFn,
  timeoutMs = 10000,
  message = "muse.ai operation timed out",
  { signal = undefined, isEvalTimeout = false } = {}
) {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new DOMException("Request aborted", "AbortError")
    );
  }
  let targetPromise;
  try {
    targetPromise = Promise.resolve(typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn);
  } catch (syncErr) {
    return Promise.reject(syncErr);
  }
  // Prevent UnhandledPromiseRejection if the underlying Playwright call settles after timeout.
  targetPromise.catch(() => {});

  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  if (!hasTimeout && !signal) return targetPromise;

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener?.("abort", onAbort);
    };

    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      finishReject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("Request aborted", "AbortError")
      );
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (hasTimeout) {
      timer = setTimeout(() => {
        const err = new MuseWebTimeoutError(message);
        if (isEvalTimeout) err.isEvalTimeout = true;
        finishReject(err);
      }, timeoutMs);
      timer.unref?.();
    }

    targetPromise.then(finishResolve, finishReject);
  });
}

export async function evaluateWithTimeout(
  page,
  script,
  { timeoutMs = 10000, signal = undefined } = {}
) {
  if (!page || typeof page.evaluate !== "function") return null;
  return await withBoundedTimeout(
    () => page.evaluate(script),
    timeoutMs,
    `muse.ai page.evaluate timed out after ${timeoutMs}ms`,
    { signal, isEvalTimeout: true }
  );
}

export class MuseWebSavedThreadUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "MuseWebSavedThreadUnavailableError";
  }
}

/** The previous turn on this account never released its lease (leaked or hung). */
export class MuseWebLeaseTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = "MuseWebLeaseTimeoutError";
  }
}

// accountKey -> { locked: boolean, token: symbol, acquiredAt: number, waiters: Array<{ resolve, reject, onAbort, timer, signal }> }
const accountLocks = new Map();
// accountKey -> { page, poolKey, lastCookieHeader, lastSessionRenewedAt, rateLimited, detachListeners, idleTimer }
const warmTabs = new Map();
// accountKey -> { consecutiveDeltaStalls: number, deltaCooldownUntil: number }
const deltaHealthByAccount = new Map();

export function isMuseDeltaCooldownActive(accountKey, now = Date.now()) {
  const key = String(accountKey || "");
  if (!key) return false;
  const entry = deltaHealthByAccount.get(key);
  return Boolean(entry && Number(entry.deltaCooldownUntil || 0) > now);
}

export function recordMuseDeltaStall(
  accountKey,
  now = Date.now(),
  { threshold = MUSE_DELTA_STALL_THRESHOLD, cooldownMs = MUSE_DELTA_COOLDOWN_MS } = {}
) {
  const key = String(accountKey || "default");
  const entry = deltaHealthByAccount.get(key) || { consecutiveDeltaStalls: 0, deltaCooldownUntil: 0 };
  entry.consecutiveDeltaStalls += 1;
  if (entry.consecutiveDeltaStalls >= threshold) {
    entry.deltaCooldownUntil = now + cooldownMs;
  }
  deltaHealthByAccount.set(key, entry);
  return {
    consecutiveDeltaStalls: entry.consecutiveDeltaStalls,
    deltaCooldownUntil: entry.deltaCooldownUntil,
    cooldownActivated: entry.deltaCooldownUntil > now,
  };
}

export function recordMuseDeltaSuccess(accountKey) {
  const key = String(accountKey || "");
  if (!key) return;
  deltaHealthByAccount.delete(key);
}

export function resolveMuseAccountKey(connectionId, rawCookie) {
  if (connectionId && String(connectionId).trim()) {
    return `conn:${String(connectionId).trim()}`;
  }
  const sessHash = extractMuseSessHash(rawCookie);
  if (sessHash) return `sess:${sessHash}`;
  const fallbackHash = createHash("sha256")
    .update(String(rawCookie || ""))
    .digest("hex")
    .slice(0, 16);
  return `raw:${fallbackHash}`;
}

export function isAccountBusy(accountKey) {
  const entry = accountLocks.get(accountKey);
  return Boolean(entry?.locked);
}

function rejectWithAbortReason(signal) {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException("Request aborted", "AbortError");
}

/**
 * Acquire an exclusive per-account lease (concurrency = 1 per account).
 * Returns an async-safe `release()` function.
 *
 * `release()` is idempotent and hands the lock straight to the next waiter, so a
 * plain `finally { release() }` can never leak the account. A lease held past
 * `ACCOUNT_LEASE_STALE_MS` is treated as leaked and reclaimed on the next acquire.
 */
export function acquireAccountLease(accountKey, signal) {
  const key = String(accountKey || "default");
  if (signal?.aborted) {
    return Promise.reject(rejectWithAbortReason(signal));
  }

  let lock = accountLocks.get(key);
  if (!lock) {
    lock = { locked: false, token: null, acquiredAt: 0, waiters: [] };
    accountLocks.set(key, lock);
  }
  if (lock.locked && Date.now() - (lock.acquiredAt || 0) > ACCOUNT_LEASE_STALE_MS) {
    // Leaked lease (client vanished mid-stream). Reclaim instead of deadlocking.
    lock.locked = false;
    lock.token = null;
    lock.acquiredAt = 0;
  }

  const makeRelease = (token) => {
    // Idempotency is per-lease-token, not per acquire() call: a lease handed to a
    // waiter is created inside the previous holder's closure, so a single shared
    // flag would make the new holder's release() a silent no-op and wedge the account.
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // A stale reclaimer may have already replaced the lock owner; a late release
      // from the old holder must not unlock the new one.
      if (lock.token !== token) return;
      lock.locked = false;
      lock.token = null;
      lock.acquiredAt = 0;
      while (lock.waiters.length > 0) {
        const next = lock.waiters.shift();
        if (next.timer) clearTimeout(next.timer);
        if (next.signal && next.onAbort) {
          next.signal.removeEventListener("abort", next.onAbort);
        }
        if (next.signal?.aborted) continue;
        const nextToken = Symbol("muse-lease");
        lock.locked = true;
        lock.token = nextToken;
        lock.acquiredAt = Date.now();
        next.resolve(makeRelease(nextToken));
        return;
      }
      if (lock.waiters.length === 0) {
        accountLocks.delete(key);
      }
    };
  };

  if (!lock.locked) {
    const token = Symbol("muse-lease");
    lock.locked = true;
    lock.token = token;
    lock.acquiredAt = Date.now();
    return Promise.resolve(makeRelease(token));
  }

  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, signal, onAbort: null, timer: null };
    const cleanup = () => {
      if (waiter.timer) {
        clearTimeout(waiter.timer);
        waiter.timer = null;
      }
      const idx = lock.waiters.indexOf(waiter);
      if (idx !== -1) lock.waiters.splice(idx, 1);
      if (waiter.onAbort) {
        waiter.signal?.removeEventListener?.("abort", waiter.onAbort);
        waiter.onAbort = null;
      }
    };
    if (signal) {
      waiter.onAbort = () => {
        cleanup();
        reject(rejectWithAbortReason(signal));
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    // Never wait forever for a lease: surface a timeout instead of a silent hang.
    waiter.timer = setTimeout(() => {
      cleanup();
      reject(new MuseWebLeaseTimeoutError(
        `muse.ai account is still busy after ${Math.round(ACCOUNT_LEASE_WAIT_TIMEOUT_MS / 1000)}s`
      ));
    }, ACCOUNT_LEASE_WAIT_TIMEOUT_MS);
    waiter.timer.unref?.();
    lock.waiters.push(waiter);
  });
}

function normalizeUrlForMatch(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
  try {
    const u = new URL(rawUrl.trim());
    const cleanPath = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.origin.toLowerCase()}${cleanPath}`;
  } catch {
    return rawUrl.trim().replace(/\/+$/, "");
  }
}

function isPageClosed(page) {
  if (!page) return true;
  if (typeof page.isClosed === "function") {
    try {
      return Boolean(page.isClosed());
    } catch {
      return true;
    }
  }
  return false;
}

function attachPageListeners(tab) {
  const page = tab.page;
  if (!page || typeof page.on !== "function") {
    tab.detachListeners = () => {};
    return;
  }
  const onResponse = (res) => {
    try {
      const status = typeof res?.status === "function" ? res.status() : 0;
      const url = typeof res?.url === "function" ? res.url() : "";
      if (status === 429 && /^https:\/\/(?:www\.)?muse\.ai\/api\//i.test(url)) {
        tab.rateLimited = true;
      }
    } catch {
      /* ignore listener errors */
    }
  };
  const onBroken = () => {
    tab.broken = true;
  };
  page.on("response", onResponse);
  page.on("crash", onBroken);
  page.on("close", onBroken);
  tab.detachListeners = () => {
    try {
      page.off?.("response", onResponse);
      page.removeListener?.("response", onResponse);
      page.off?.("crash", onBroken);
      page.removeListener?.("crash", onBroken);
      page.off?.("close", onBroken);
      page.removeListener?.("close", onBroken);
    } catch {
      /* ignore */
    }
  };
}

async function closeTabQuietly(tab) {
  if (!tab) return;
  tab.unpinContext?.();
  tab.unpinContext = null;
  if (tab.idleTimer) {
    clearTimeout(tab.idleTimer);
    tab.idleTimer = null;
  }
  tab.detachListeners?.();
  if (tab.page && !isPageClosed(tab.page)) {
    // A wedged renderer must never pin the account lease behind page.close(),
    // so the close is bounded and failures are swallowed.
    const closing = Promise.resolve(tab.page.close?.()).catch(() => {});
    await Promise.race([
      closing,
      new Promise((resolve) => {
        const t = setTimeout(resolve, CLOSE_PAGE_TIMEOUT_MS);
        t.unref?.();
      }),
    ]);
  }
}

/**
 * Wait until the composer can actually accept a new prompt: input present, empty,
 * and no turn still generating. Muse renders Stop in place of Send while a reply
 * streams, and `sendPrompt` cannot click a missing Send — that is the silent
 * "turn 2 never sends" failure on a reused warm tab.
 */
async function waitForSavedThreadHydration(page, signal) {
  if (!page || typeof page.evaluate !== "function") return;
  const checkScript = `(() => Boolean(document.querySelector(${JSON.stringify(dom.AGENT_BUBBLE)}) || document.querySelector(${JSON.stringify(dom.USER_BUBBLE)})))()`;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !signal?.aborted) {
    const hasBubbles = await evaluateWithTimeout(page, checkScript, { timeoutMs: 5000, signal }).catch(
      () => null
    );
    // Mock pages return {} or null on unknown scripts; only keep polling when the real DOM returns `false`.
    if (hasBubbles !== false) return;
    await sleepAbortable(150, signal);
  }
}

async function waitForComposerIdle(page, { timeoutMs = COMPOSER_IDLE_TIMEOUT_MS, signal, log } = {}) {
  const deadline = Date.now() + timeoutMs;
  let state = null;
  while (Date.now() < deadline) {
    if (signal?.aborted) return state;
    try {
      state = (await evaluateWithTimeout(page, dom.COMPOSER_STATE, { timeoutMs: 5000, signal })) || {};
    } catch {
      state = null;
    }
    if (state === null) {
      // Transient evaluate failure (the SPA is mid-navigation): keep polling until
      // the deadline instead of returning early and skipping the idle wait entirely.
      await sleepAbortable(150, signal);
      continue;
    }
    // Unknown page shape (no boolean hasInput): never block the turn.
    if (typeof state.hasInput !== "boolean") return state;
    if (state.hasInput === false) {
      return state; // composer not mounted; waitForThreadReady already ran
    } else if (state.generating) {
      log?.debug?.("MUSE-WEB", "composer still generating; waiting before send");
    } else if (typeof state.value === "string" && state.value.trim()) {
      // Leftover draft from the previous turn would be prepended to our prompt.
      await evaluateWithTimeout(page, dom.fillInputScript(""), { timeoutMs: 5000, signal }).catch(
        () => null
      );
    } else {
      return state;
    }
    await sleepAbortable(150, signal);
  }
  return state;
}

async function syncCookiesFromContext(tab, onCookieRotated) {
  if (typeof onCookieRotated !== "function" || !tab?.page) return;
  try {
    const ctx = typeof tab.page.context === "function" ? tab.page.context() : null;
    if (!ctx || typeof ctx.cookies !== "function") return;
    const browserCookies = await withBoundedTimeout(
      () => ctx.cookies([SITE]),
      5000,
      "muse.ai context.cookies timed out"
    );
    if (!Array.isArray(browserCookies) || browserCookies.length === 0) return;

    const pairs = [];
    let hasSess = false;
    for (const c of browserCookies) {
      if (!c?.name || !c?.value) continue;
      if (c.name === "hatch_sess") hasSess = true;
      pairs.push({ name: c.name, value: c.value });
    }
    if (!hasSess) return;

    const nextHeader = cookieHeaderOf(pairs);
    if (nextHeader && nextHeader !== tab.lastCookieHeader) {
      tab.lastCookieHeader = nextHeader;
      await Promise.resolve(onCookieRotated(nextHeader)).catch(() => {});
    }
  } catch {
    /* ignore context cookie sync errors */
  }
}

/**
 * Acquire a ready Muse tab (reusing the account's warm tab if healthy, or opening a new page).
 * Caller should hold `acquireAccountLease(accountKey, signal)` around the full turn lifecycle.
 */
export async function acquireMuseTab({
  accountKey,
  rawCookie,
  targetUrl = NEW_THREAD_URL,
  allowAnyMusePage = false,
  proxyOptions = null,
  onCookieRotated = null,
  navTimeoutMs = DEFAULT_NAV_TIMEOUT_MS,
  waitForReady,
  signal,
  log,
}) {
  const key = String(accountKey || resolveMuseAccountKey(null, rawCookie));
  const wantedIsSavedThread = isMuseThreadUrl(targetUrl);

  const warm = warmTabs.get(key);
  if (warm) {
    warmTabs.delete(key);
    if (warm.idleTimer) {
      clearTimeout(warm.idleTimer);
      warm.idleTimer = null;
    }

    const contextAlive =
      !warm.poolKey ||
      typeof touchBrowserContext !== "function" ||
      touchBrowserContext(warm.poolKey);
    if (!warm.broken && !isPageClosed(warm.page) && contextAlive) {
      try {
        warm.rateLimited = false;
        const now = Date.now();
        if (now - (warm.lastSessionRenewedAt || 0) >= WARM_SESSION_RENEW_INTERVAL_MS) {
          const renewed = await renewSession(warm.lastCookieHeader || rawCookie, {
            wakeVm: true,
            wakeOnlyIfNotRunning: true,
            confirmVmRunning: true,
            confirmSeconds: 10,
            proxyOptions,
            onCookieRotated,
            signal,
          });
          warm.lastCookieHeader = renewed.cookieHeader;
          warm.lastSessionRenewedAt = now;
          const ctx = typeof warm.page.context === "function" ? warm.page.context() : null;
          if (ctx && typeof ctx.addCookies === "function") {
            await withBoundedTimeout(
              () => ctx.addCookies(toMuseCookies(renewed.cookieHeader, renewed.cookieExpires)),
              5000,
              "muse.ai warm addCookies timed out",
              { signal }
            );
          }
        }

        const currentUrl = typeof warm.page.url === "function" ? warm.page.url() : "";
        const alreadyOnTarget =
          (allowAnyMusePage && /^https:\/\/(?:www\.)?muse\.ai(?:\/|$)/i.test(currentUrl)) ||
          (wantedIsSavedThread &&
            normalizeUrlForMatch(currentUrl) === normalizeUrlForMatch(targetUrl));

        if (alreadyOnTarget) {
          const state =
            (await evaluateWithTimeout(warm.page, dom.PAGE_STATE, { timeoutMs: 5000, signal }).catch(
              () => null
            )) || {};
          const headText = String(state.head || "");
          const anyPageReady =
            allowAnyMusePage &&
            Boolean(state.href) &&
            !headText.includes("Connecting...") &&
            !dom.LOGIN_HINTS.some((hint) => headText.toLowerCase().includes(hint));
          if (state.ready || anyPageReady) {
            if (!allowAnyMusePage) {
              await waitForComposerIdle(warm.page, { signal, log });
            }
            warm.unpinContext =
              warm.poolKey && typeof pinBrowserContext === "function"
                ? pinBrowserContext(warm.poolKey)
                : null;
            return { tab: warm, reusedWarmTab: true, navigated: false };
          }
        }

        await warm.page.goto(targetUrl, {
          waitUntil: "domcontentloaded",
          timeout: navTimeoutMs,
        });
        if (typeof waitForReady === "function") {
          await waitForReady(warm.page);
        }
        if (!allowAnyMusePage) {
          // SPA route swap keeps the previous document's textarea/hydration state for a
          // moment; wait for the NEW composer to be idle before the caller types.
          await waitForComposerIdle(warm.page, { signal, log });
        }
        if (wantedIsSavedThread) {
          const finalUrl = typeof warm.page.url === "function" ? warm.page.url() : "";
          if (!isMuseThreadUrl(finalUrl)) {
            throw new MuseWebSavedThreadUnavailableError(
              `Saved Muse thread is no longer available (redirected to ${finalUrl || "unknown"})`
            );
          }
          await waitForSavedThreadHydration(warm.page, signal);
        }
        warm.unpinContext =
          warm.poolKey && typeof pinBrowserContext === "function"
            ? pinBrowserContext(warm.poolKey)
            : null;
        return { tab: warm, reusedWarmTab: true, navigated: true };
      } catch (err) {
        await closeTabQuietly(warm);
        if (err instanceof MuseWebSavedThreadUnavailableError || signal?.aborted) {
          throw err;
        }
        log?.debug?.("MUSE-WEB", `Warm tab discarded, opening fresh page: ${err?.message || err}`);
      }
    } else {
      await closeTabQuietly(warm);
    }
  }

  // Cold path: renew session (+ wake cloud VM) and open page in pooled context
  const session = await renewSession(rawCookie, {
    proxyOptions,
    onCookieRotated,
    signal,
  });
  log?.debug?.(
    "MUSE-WEB",
    `session renewed (status=${session.meta.session_status ?? "?"}, vm=${session.meta.vm_state ?? "?"})`
  );

  const poolKey = `muse-web:${key}`;
  const executablePath = resolveSystemChromeExecutable();
  let pooled = await acquireBrowserContext(poolKey, {
    cookieDomain: ".muse.ai",
    cookieString: session.cookieHeader,
    ...(executablePath ? { executablePath } : {}),
  });

  try {
    await withBoundedTimeout(
      () => pooled.context.addCookies(toMuseCookies(session.cookieHeader, session.cookieExpires)),
      5000,
      "muse.ai addCookies timed out",
      { signal }
    );
  } catch {
    await releaseBrowserContext(poolKey);
    pooled = await acquireBrowserContext(poolKey, {
      cookieDomain: ".muse.ai",
      cookieString: session.cookieHeader,
      ...(executablePath ? { executablePath } : {}),
    });
  }

  const page = await withBoundedTimeout(
    () => pooled.context.newPage(),
    15000,
    "muse.ai newPage timed out",
    { signal }
  );
  const tab = {
    accountKey: key,
    poolKey,
    page,
    lastCookieHeader: session.cookieHeader,
    lastSessionRenewedAt: Date.now(),
    rateLimited: false,
    broken: false,
    unpinContext: null,
    detachListeners: null,
    idleTimer: null,
  };
  attachPageListeners(tab);
  tab.unpinContext =
    poolKey && typeof pinBrowserContext === "function" ? pinBrowserContext(poolKey) : null;

  try {
    await page.goto(targetUrl, {
      waitUntil: "domcontentloaded",
      timeout: navTimeoutMs,
    });
    if (typeof waitForReady === "function") {
      await waitForReady(page);
    }
    if (!allowAnyMusePage) {
      await waitForComposerIdle(page, { signal, log });
    }
    if (wantedIsSavedThread) {
      const finalUrl = typeof page.url === "function" ? page.url() : "";
      if (!isMuseThreadUrl(finalUrl)) {
        throw new MuseWebSavedThreadUnavailableError(
          `Saved Muse thread is no longer available (redirected to ${finalUrl || "unknown"})`
        );
      }
      await waitForSavedThreadHydration(page, signal);
    }
    return { tab, reusedWarmTab: false, navigated: true };
  } catch (err) {
    await closeTabQuietly(tab);
    throw err;
  }
}

/**
 * Return a tab to the warm idle pool when `reusable` is true and the tab is healthy;
 * otherwise close it immediately.
 */
export async function releaseMuseTab(
  accountKey,
  tab,
  { reusable = true, onCookieRotated = null, idleTtlMs = WARM_TAB_IDLE_TTL_MS } = {}
) {
  if (!tab) return;
  tab.unpinContext?.();
  tab.unpinContext = null;
  const key = String(accountKey || tab.accountKey || "default");

  if (!reusable || tab.broken || tab.rateLimited || isPageClosed(tab.page)) {
    await closeTabQuietly(tab);
    return;
  }

  await syncCookiesFromContext(tab, onCookieRotated);

  const prev = warmTabs.get(key);
  if (prev && prev !== tab) {
    warmTabs.delete(key);
    await closeTabQuietly(prev);
  }

  if (tab.poolKey && typeof touchBrowserContext === "function") {
    touchBrowserContext(tab.poolKey);
  }
  tab.rateLimited = false;
  tab.idleTimer = setTimeout(() => {
    if (warmTabs.get(key) === tab) {
      warmTabs.delete(key);
    }
    void closeTabQuietly(tab);
  }, idleTtlMs);
  tab.idleTimer.unref?.();
  warmTabs.set(key, tab);
}

export function isThreadOpenInWarmTab(accountKey, sessionId) {
  const cleanAccount = String(accountKey || "");
  const cleanSession = typeof sessionId === "string" ? sessionId.trim().toLowerCase() : "";
  if (!cleanAccount || !cleanSession) return false;
  const warm = warmTabs.get(cleanAccount);
  if (!warm || warm.broken || isPageClosed(warm.page)) return false;
  const url = typeof warm.page?.url === "function" ? String(warm.page.url()).toLowerCase() : "";
  return url.includes(cleanSession);
}

export async function resetMuseTabPoolForTests() {
  for (const [key, tab] of warmTabs.entries()) {
    warmTabs.delete(key);
    await closeTabQuietly(tab);
  }
  accountLocks.clear();
  deltaHealthByAccount.clear();
}
