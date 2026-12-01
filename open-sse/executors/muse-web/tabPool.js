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
import { acquireBrowserContext, releaseBrowserContext } from "../../services/browserPool.js";
import { resolveSystemChromeExecutable } from "../browserExecutableCheck.js";
import * as dom from "./dom.js";
import {
  cookieHeaderOf,
  extractMuseSessHash,
  isMuseThreadUrl,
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
const sleepQuietly = (ms) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });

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
  page.on("response", onResponse);
  tab.detachListeners = () => {
    try {
      page.off?.("response", onResponse);
      page.removeListener?.("response", onResponse);
    } catch {
      /* ignore */
    }
  };
}

async function closeTabQuietly(tab) {
  if (!tab) return;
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
async function waitForComposerIdle(page, { timeoutMs = COMPOSER_IDLE_TIMEOUT_MS, signal, log } = {}) {
  const deadline = Date.now() + timeoutMs;
  let state = null;
  while (Date.now() < deadline) {
    if (signal?.aborted) return state;
    try {
      state = (await page.evaluate(dom.COMPOSER_STATE)) || {};
    } catch {
      state = null;
    }
    if (state === null) {
      // Transient evaluate failure (the SPA is mid-navigation): keep polling until
      // the deadline instead of returning early and skipping the idle wait entirely.
      await sleepQuietly(150);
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
      await page.evaluate(dom.fillInputScript("")).catch(() => null);
    } else {
      return state;
    }
    await sleepQuietly(150);
  }
  return state;
}

async function syncCookiesFromContext(tab, onCookieRotated) {
  if (typeof onCookieRotated !== "function" || !tab?.page) return;
  try {
    const ctx = typeof tab.page.context === "function" ? tab.page.context() : null;
    if (!ctx || typeof ctx.cookies !== "function") return;
    const browserCookies = await ctx.cookies([SITE]);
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

    if (!isPageClosed(warm.page)) {
      try {
        warm.rateLimited = false;
        const now = Date.now();
        if (now - (warm.lastSessionRenewedAt || 0) >= WARM_SESSION_RENEW_INTERVAL_MS) {
          const renewed = await renewSession(warm.lastCookieHeader || rawCookie, {
            wakeVm: false,
            confirmVmRunning: false,
            proxyOptions,
            onCookieRotated,
            signal,
          });
          warm.lastCookieHeader = renewed.cookieHeader;
          warm.lastSessionRenewedAt = now;
          const ctx = typeof warm.page.context === "function" ? warm.page.context() : null;
          if (ctx && typeof ctx.addCookies === "function") {
            await ctx.addCookies(toMuseCookies(renewed.cookieHeader, renewed.cookieExpires));
          }
        }

        const currentUrl = typeof warm.page.url === "function" ? warm.page.url() : "";
        const alreadyOnTarget =
          (allowAnyMusePage && /^https:\/\/(?:www\.)?muse\.ai(?:\/|$)/i.test(currentUrl)) ||
          (wantedIsSavedThread &&
            normalizeUrlForMatch(currentUrl) === normalizeUrlForMatch(targetUrl));

        if (alreadyOnTarget) {
          const state = (await warm.page.evaluate(dom.PAGE_STATE).catch(() => null)) || {};
          if (state.ready || allowAnyMusePage) {
            if (!allowAnyMusePage) {
              await waitForComposerIdle(warm.page, { signal, log });
            }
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
        }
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
    await pooled.context.addCookies(toMuseCookies(session.cookieHeader, session.cookieExpires));
  } catch {
    await releaseBrowserContext(poolKey);
    pooled = await acquireBrowserContext(poolKey, {
      cookieDomain: ".muse.ai",
      cookieString: session.cookieHeader,
      ...(executablePath ? { executablePath } : {}),
    });
  }

  const page = await pooled.context.newPage();
  const tab = {
    accountKey: key,
    poolKey,
    page,
    lastCookieHeader: session.cookieHeader,
    lastSessionRenewedAt: Date.now(),
    rateLimited: false,
    detachListeners: null,
    idleTimer: null,
  };
  attachPageListeners(tab);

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
  const key = String(accountKey || tab.accountKey || "default");

  if (!reusable || tab.rateLimited || isPageClosed(tab.page)) {
    await closeTabQuietly(tab);
    return;
  }

  await syncCookiesFromContext(tab, onCookieRotated);

  const prev = warmTabs.get(key);
  if (prev && prev !== tab) {
    warmTabs.delete(key);
    await closeTabQuietly(prev);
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

export async function resetMuseTabPoolForTests() {
  for (const [key, tab] of warmTabs.entries()) {
    warmTabs.delete(key);
    await closeTabQuietly(tab);
  }
  accountLocks.clear();
}
