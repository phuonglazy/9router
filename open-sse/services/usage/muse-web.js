// Usage & Plan Quota Fetcher for `muse-web` (`https://muse.ai`).
//
// Reads up to 3 clean quota rows:
// 1. `Weekly limit`: extracted from Muse's Settings / Usage dialog + RSC Flight `subscription`
//    payload via `tabPool` (pointer-clicking `[data-testid="hatch-dock-more"]` -> `Settings`).
// 2. `Additional tokens`: non-expiring top-up / starter grant (`0% used (1B tokens left)`).
// 3. `Tokens (24h)`: per-connection `isUsageCounter: true` token & request counter.

import { normalizeCookieHeaderInput } from "../../utils/webCookieAuth.js";
import * as dom from "../../executors/muse-web/dom.js";
import {
  extractMuseSessHash,
  MuseWebAuthError,
  NEW_THREAD_URL,
  parseCookiePairs,
  renewSession,
} from "../../executors/muse-web/session.js";
import {
  acquireAccountLease,
  acquireMuseTab,
  isAccountBusy,
  releaseMuseTab,
  resolveMuseAccountKey,
} from "../../executors/muse-web/tabPool.js";

export const MUSE_USAGE_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DIALOG_POLL_TIMEOUT_MS = 5500;
const READY_TIMEOUT_MS = 30000;

// connId -> { expiresAt, cookieFingerprint, parsedUsage }
const usageCache = new Map();
// connId -> Promise
const inFlightRequests = new Map();

export function resetMuseWebUsageCacheForTests() {
  usageCache.clear();
  inFlightRequests.clear();
}

const sleep = (ms) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });

function parseIsoResetIfValid(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Require a 4-digit year before calling Date.parse so partial labels like "Dec 2"
  // or "Monday" do not resolve to year 2001 (`2001-12-02T...` in the past).
  if (!/\b20\d{2}\b/.test(trimmed)) return null;
  const ts = Date.parse(trimmed);
  return Number.isFinite(ts) ? new Date(ts).toISOString() : null;
}

function buildTokenCounterRow({
  usedTokens = 0,
  promptTokens = 0,
  completionTokens = 0,
  requests = 0,
  colorPercentage = 100,
  emptyMessage = "",
}) {
  const safeUsed = Number.isFinite(usedTokens) && usedTokens >= 0 ? usedTokens : 0;
  const safePrompt = Number.isFinite(promptTokens) && promptTokens >= 0 ? promptTokens : 0;
  const safeCompletion =
    Number.isFinite(completionTokens) && completionTokens >= 0 ? completionTokens : 0;
  const safeReqs = Number.isFinite(requests) && requests >= 0 ? requests : 0;
  const hasSplit = safePrompt > 0 || safeCompletion > 0;

  return {
    used: safeUsed,
    total: 0,
    isUsageCounter: true,
    unit: "tokens",
    remainingPercentage: 100,
    colorPercentage,
    counterLabel: `${safeReqs} reqs`,
    counterDetail: hasSplit
      ? `Input: ${safePrompt.toLocaleString()} · Output: ${safeCompletion.toLocaleString()} · ${safeReqs} reqs`
      : `${safeUsed.toLocaleString()} tokens · ${safeReqs} reqs`,
    emptyMessage,
  };
}

function buildExpiredMuseUsageResult(localTokenStats) {
  return {
    plan: "Muse Web",
    weeklyUsedPct: null,
    extraUsedPct: null,
    extraLeft: null,
    extraLeftLabel: null,
    resetLabel: null,
    sessionExpired: true,
    quotas: {
      "Tokens (24h)": buildTokenCounterRow({
        usedTokens: Number(localTokenStats?.tokens24h || 0),
        promptTokens: Number(localTokenStats?.promptTokens24h || 0),
        completionTokens: Number(localTokenStats?.completionTokens24h || 0),
        requests: Number(localTokenStats?.requests24h || 0),
        colorPercentage: 50,
        emptyMessage: "Phiên hết hạn · Login lại",
      }),
    },
  };
}

export function buildMuseUsageResult(parsedUsage, localTokenStats) {
  const quotas = {};
  const hasWeekly =
    parsedUsage &&
    typeof parsedUsage.weeklyUsedPct === "number" &&
    Number.isFinite(parsedUsage.weeklyUsedPct);

  if (hasWeekly) {
    const usedPct = Math.max(0, Math.min(100, parsedUsage.weeklyUsedPct));
    const remainingPercentage = Math.max(
      0,
      Math.min(100, Math.round((100 - usedPct) * 100) / 100)
    );
    const resolvedResetIso =
      parsedUsage.resetAtIso || parseIsoResetIfValid(parsedUsage.resetsAt);

    quotas["Weekly limit"] = {
      used: usedPct,
      total: 100,
      remainingPercentage,
      unit: "%",
      resetAt: resolvedResetIso,
      ...(parsedUsage.resetsAt ? { resetLabel: parsedUsage.resetsAt } : {}),
      ...(!resolvedResetIso && parsedUsage.resetsAt
        ? { emptyMessage: `Resets ${parsedUsage.resetsAt}` }
        : {}),
      ...(Number.isFinite(parsedUsage.extraLeft) ? { extraLeft: parsedUsage.extraLeft } : {}),
    };
  }

  const hasExtra =
    parsedUsage &&
    (typeof parsedUsage.extraUsedPct === "number" ||
      Boolean(parsedUsage.extraLeftLabel) ||
      Number.isFinite(parsedUsage.extraLeft));

  if (hasExtra) {
    const extraUsed =
      typeof parsedUsage.extraUsedPct === "number" && Number.isFinite(parsedUsage.extraUsedPct)
        ? Math.max(0, Math.min(100, parsedUsage.extraUsedPct))
        : 0;
    const extraRemainingPct = Math.max(
      0,
      Math.min(100, Math.round((100 - extraUsed) * 100) / 100)
    );
    const leftText =
      parsedUsage.extraLeftLabel ||
      (Number.isFinite(parsedUsage.extraLeft)
        ? `${parsedUsage.extraLeft.toLocaleString()} left`
        : "");
    const emptyMessage = [
      leftText,
      parsedUsage.extraNeverExpires ? "Never expires" : "",
    ]
      .filter(Boolean)
      .join(" · ");

    quotas["Additional tokens"] = {
      used: extraUsed,
      total: 100,
      remainingPercentage: extraRemainingPct,
      unit: "%",
      resetAt: null,
      ...(emptyMessage ? { emptyMessage } : {}),
      ...(parsedUsage.extraNeverExpires ? { neverExpires: true } : {}),
    };
  }

  quotas["Tokens (24h)"] = buildTokenCounterRow({
    usedTokens: Number(localTokenStats?.tokens24h || 0),
    promptTokens: Number(localTokenStats?.promptTokens24h || 0),
    completionTokens: Number(localTokenStats?.completionTokens24h || 0),
    requests: Number(localTokenStats?.requests24h || 0),
    colorPercentage: 100,
    emptyMessage: "24h · Muse Web",
  });

  return {
    plan: parsedUsage?.plan || "Muse Web",
    weeklyUsedPct: hasWeekly ? parsedUsage.weeklyUsedPct : null,
    extraUsedPct: hasExtra ? (parsedUsage.extraUsedPct ?? 0) : null,
    extraLeft: Number.isFinite(parsedUsage?.extraLeft) ? parsedUsage.extraLeft : null,
    extraLeftLabel: parsedUsage?.extraLeftLabel || null,
    resetLabel: parsedUsage?.resetsAt || null,
    sessionExpired: false,
    quotas,
  };
}

function mergeMuseUsageSources(flight, domParsed) {
  if (!flight?.found && !domParsed?.found) return null;
  const f = flight?.found ? flight : {};
  const d = domParsed?.found ? domParsed : {};

  return {
    plan: d.plan || f.plan || null,
    tierName: f.tierName || null,
    weeklyUsedPct:
      typeof f.weeklyUsedPct === "number"
        ? f.weeklyUsedPct
        : typeof d.weeklyUsedPct === "number"
          ? d.weeklyUsedPct
          : null,
    resetAtIso: f.resetAtIso || null,
    resetsAt: d.resetsAt || f.resetsAt || null,
    extraUsedPct:
      typeof d.extraUsedPct === "number"
        ? d.extraUsedPct
        : typeof f.extraUsedPct === "number"
          ? f.extraUsedPct
          : null,
    extraLeft:
      typeof d.extraLeft === "number"
        ? d.extraLeft
        : typeof f.extraLeft === "number"
          ? f.extraLeft
          : null,
    extraLeftLabel: d.extraLeftLabel || f.extraLeftLabel || null,
    extraNeverExpires: Boolean(d.extraNeverExpires || f.extraNeverExpires),
    found: true,
  };
}

async function waitForPageReadyForUsage(page) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const state = (await page.evaluate(dom.PAGE_STATE)) || {};
      if (state.ready) return;
      const head = String(state.head || "").toLowerCase();
      if (dom.LOGIN_HINTS.some((h) => head.includes(h))) {
        throw new MuseWebAuthError("muse.ai redirected to login");
      }
    } catch (err) {
      if (err instanceof MuseWebAuthError) throw err;
    }
    await sleep(200);
  }
}

async function clickTargetPointOrFallback(page, locateRes, fallbackClickScript) {
  if (
    typeof page?.mouse?.click === "function" &&
    typeof locateRes?.x === "number" &&
    Number.isFinite(locateRes.x) &&
    typeof locateRes?.y === "number" &&
    Number.isFinite(locateRes.y)
  ) {
    await page.mouse.click(locateRes.x, locateRes.y);
    return;
  }
  if (fallbackClickScript) {
    await page.evaluate(fallbackClickScript).catch(() => null);
  }
}

async function dismissOpenOverlays(page) {
  await page.keyboard?.press?.("Escape").catch(() => {});
  await sleep(60);
  await page.keyboard?.press?.("Escape").catch(() => {});
}

async function scrapeMuseUsageFromPage(page) {
  let flightParsed = null;
  let lastDomParsed = null;
  const pendingReads = new Set();

  const onResponse = (res) => {
    try {
      const url = typeof res?.url === "function" ? res.url() : "";
      if (!/^https:\/\/(?:www\.)?muse\.ai(?:\/|$)/i.test(url)) return;
      const status = typeof res?.status === "function" ? res.status() : 0;
      if (status < 200 || status >= 300 || typeof res?.text !== "function") return;
      const p = Promise.resolve(res.text())
        .then((txt) => {
          if (!txt || !txt.includes("subscription")) return;
          const parsed = dom.parseMuseSubscriptionPayload(txt);
          if (parsed.found) {
            flightParsed = parsed;
          }
        })
        .catch(() => {})
        .finally(() => {
          pendingReads.delete(p);
        });
      pendingReads.add(p);
    } catch {
      /* ignore listener errors */
    }
  };

  page.on?.("response", onResponse);

  try {
    await dismissOpenOverlays(page);

    const hasRealMouse = typeof page?.mouse?.click === "function";
    const entryScript = hasRealMouse
      ? dom.QUOTA_SETTINGS_ENTRY
      : dom.quotaSettingsEntryScript(true);
    const menuScript = hasRealMouse
      ? dom.QUOTA_MENU_ITEM
      : dom.quotaMenuItemScript(true);

    const entryRes = (await page.evaluate(entryScript).catch(() => null)) || {};
    if (entryRes.ok) {
      if (hasRealMouse) {
        await clickTargetPointOrFallback(page, entryRes, dom.quotaSettingsEntryScript(true));
      }
      await sleep(300);
    }

    let menuRes = (await page.evaluate(menuScript).catch(() => null)) || {};
    if (!menuRes.ok && entryRes.ok) {
      for (let retry = 0; retry < 2 && !menuRes.ok; retry += 1) {
        await sleep(250);
        menuRes = (await page.evaluate(menuScript).catch(() => null)) || {};
      }
    }
    if (menuRes.ok && !menuRes.alreadyOpen) {
      if (hasRealMouse) {
        await clickTargetPointOrFallback(page, menuRes, dom.quotaMenuItemScript(true));
      }
      await sleep(350);
    }

    const deadline = Date.now() + DIALOG_POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const dialogRes = (await page.evaluate(dom.QUOTA_DIALOG_TEXT).catch(() => null)) || {};
      if (dialogRes.ok && dialogRes.text) {
        const parsed = dom.parseMuseUsageText(dialogRes.text);
        if (parsed.found) {
          lastDomParsed = parsed;
          if (parsed.weeklyUsedPct !== null || flightParsed?.weeklyUsedPct !== null) {
            if (pendingReads.size > 0) {
              await Promise.race([Promise.allSettled([...pendingReads]), sleep(150)]);
            }
            return mergeMuseUsageSources(flightParsed, lastDomParsed);
          }
        }
      }
      if (flightParsed?.found && flightParsed.weeklyUsedPct !== null && lastDomParsed?.found) {
        return mergeMuseUsageSources(flightParsed, lastDomParsed);
      }
      await sleep(250);
    }

    if (pendingReads.size > 0) {
      await Promise.race([Promise.allSettled([...pendingReads]), sleep(150)]);
    }
    return mergeMuseUsageSources(flightParsed, lastDomParsed);
  } finally {
    try {
      page.off?.("response", onResponse);
      page.removeListener?.("response", onResponse);
    } catch {
      /* ignore */
    }
    await dismissOpenOverlays(page);
  }
}

export async function getMuseWebUsage(
  connection,
  proxyOptions = null,
  { force = false, localTokenStats = null, onCookieRotated = null } = {}
) {
  const connId = connection?.id || "default";
  const psd = connection?.providerSpecificData || {};
  let normalizedCookie = "";
  try {
    normalizedCookie = normalizeCookieHeaderInput(String(connection?.apiKey || psd?.cookie || ""));
  } catch {
    return buildExpiredMuseUsageResult(localTokenStats);
  }

  const hasSess = parseCookiePairs(normalizedCookie).some(
    (p) => p.name === "hatch_sess" && p.value.length > 0
  );
  if (!normalizedCookie || !hasSess) {
    return buildExpiredMuseUsageResult(localTokenStats);
  }

  const cookieFingerprint = extractMuseSessHash(normalizedCookie);
  const now = Date.now();
  const cached = usageCache.get(connId);

  if (
    !force &&
    cached &&
    cached.expiresAt > now &&
    cached.cookieFingerprint === cookieFingerprint
  ) {
    return buildMuseUsageResult(cached.parsedUsage, localTokenStats);
  }

  const accountKey = resolveMuseAccountKey(connection?.id || null, normalizedCookie);
  if (isAccountBusy(accountKey)) {
    const fallbackParsed =
      cached && cached.cookieFingerprint === cookieFingerprint ? cached.parsedUsage : null;
    return buildMuseUsageResult(fallbackParsed, localTokenStats);
  }

  if (!force && inFlightRequests.has(connId)) {
    return inFlightRequests.get(connId);
  }

  const fetchPromise = (async () => {
    let releaseLease = null;
    let tab = null;
    let tabHealthy = false;
    try {
      releaseLease = await acquireAccountLease(accountKey);
      const acquired = await acquireMuseTab({
        accountKey,
        rawCookie: normalizedCookie,
        targetUrl: NEW_THREAD_URL,
        allowAnyMusePage: true,
        proxyOptions,
        onCookieRotated,
        navTimeoutMs: READY_TIMEOUT_MS,
        waitForReady: waitForPageReadyForUsage,
      });
      tab = acquired.tab;
      const parsedUsage = await scrapeMuseUsageFromPage(tab.page);
      tabHealthy = true;

      if (parsedUsage?.found) {
        usageCache.set(connId, {
          expiresAt: Date.now() + MUSE_USAGE_CACHE_TTL_MS,
          cookieFingerprint,
          parsedUsage,
        });
      }
      return buildMuseUsageResult(parsedUsage, localTokenStats);
    } catch (err) {
      if (err instanceof MuseWebAuthError) {
        return buildExpiredMuseUsageResult(localTokenStats);
      }
      // Headless hosts without Chrome or transient DOM error: verify HTTP session liveness
      try {
        await renewSession(normalizedCookie, {
          wakeVm: false,
          confirmVmRunning: false,
          proxyOptions,
          onCookieRotated,
        });
        const staleParsed =
          cached && cached.cookieFingerprint === cookieFingerprint ? cached.parsedUsage : null;
        return buildMuseUsageResult(staleParsed, localTokenStats);
      } catch (sessionErr) {
        if (sessionErr instanceof MuseWebAuthError) {
          return buildExpiredMuseUsageResult(localTokenStats);
        }
        return buildMuseUsageResult(null, localTokenStats);
      }
    } finally {
      if (tab) {
        await releaseMuseTab(accountKey, tab, {
          reusable: tabHealthy,
          onCookieRotated: tabHealthy ? onCookieRotated : null,
        });
      }
      releaseLease?.();
      inFlightRequests.delete(connId);
    }
  })();

  inFlightRequests.set(connId, fetchPromise);
  return fetchPromise;
}
