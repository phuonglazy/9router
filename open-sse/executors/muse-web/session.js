// muse.ai session facts: cookie parsing, session fingerprint helpers, and the
// /api/session + /api/hatch/vm/wake renewal flow (ported from Muse2Api/Upstream.cs).

import { createHash, randomUUID } from "node:crypto";
import { normalizeCookieHeaderInput } from "../../utils/webCookieAuth.js";
import { geminiWebFetch, resolveEffectiveProxyUrl } from "../gemini-web/httpClient.js";

const SITE = "https://muse.ai";
const NEW_THREAD_URL = `${SITE}/thread/new`;
const SESSION_API = `${SITE}/api/session`;
const VM_WAKE_API = `${SITE}/api/hatch/vm/wake`;

// Cookies that together make up a logged-in session.
const SESSION_COOKIES = ["hatch_sess", "hatch_gw", "hatch_vml", "hatch_native_auth_device"];

const MUSE_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/140.0.0.0 Safari/537.36";

// Error kinds the executor maps to HTTP statuses.
export class MuseWebAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "MuseWebAuthError";
  }
}
export class MuseWebUpstreamError extends Error {
  constructor(message) {
    super(message);
    this.name = "MuseWebUpstreamError";
  }
}
export class MuseWebQuotaError extends Error {
  constructor(message) {
    super(message);
    this.name = "MuseWebQuotaError";
  }
}
export class MuseWebTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = "MuseWebTimeoutError";
  }
}

const COOKIE_ATTR_NAMES = new Set([
  "path",
  "domain",
  "expires",
  "max-age",
  "secure",
  "httponly",
  "samesite",
]);

function sleepAbortable(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("Request aborted", "AbortError")
      );
      return;
    }
    const timer = setTimeout(() => {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = signal
      ? () => {
          clearTimeout(timer);
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new DOMException("Request aborted", "AbortError")
          );
        }
      : null;
    if (onAbort) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function hasProxyConfigured(targetUrl, proxyOptions) {
  if (!proxyOptions || typeof proxyOptions !== "object") return false;
  if (typeof proxyOptions.vercelRelayUrl === "string" && proxyOptions.vercelRelayUrl.trim()) {
    return true;
  }
  if (proxyOptions.strictProxy === true) {
    const intended =
      Boolean(proxyOptions.proxyPoolId) ||
      proxyOptions.enabled === true ||
      proxyOptions.connectionProxyEnabled === true ||
      Boolean(String(proxyOptions.url ?? proxyOptions.connectionProxyUrl ?? "").trim());
    if (intended) return true;
  }
  return Boolean(resolveEffectiveProxyUrl(targetUrl, proxyOptions));
}

async function museFetch(url, init, proxyOptions = null) {
  if (hasProxyConfigured(url, proxyOptions)) {
    return geminiWebFetch(url, init, proxyOptions);
  }
  return fetch(url, init);
}

/**
 * Parse a raw Cookie header string into [{ name, value }] pairs, skipping
 * cookie attributes (Path, Domain, Expires, ...) that are not pairs.
 */
export function parseCookiePairs(raw) {
  return String(raw || "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const eq = part.indexOf("=");
      if (eq === -1) return null;
      const name = part.slice(0, eq).trim();
      const value = part.slice(eq + 1).trim();
      if (!name || !value) return null;
      if (COOKIE_ATTR_NAMES.has(name.toLowerCase())) return null;
      return { name, value };
    })
    .filter(Boolean);
}

export function cookieHeaderOf(pairs) {
  return pairs
    .filter((p) => p.value)
    .map((p) => `${p.name}=${p.value}`)
    .join("; ");
}

/** Missing required session cookies (empty list when the session looks complete). */
export function missingSessionCookies(pairs) {
  const names = new Set(pairs.map((p) => p.name));
  return SESSION_COOKIES.filter((name) => !names.has(name));
}

/**
 * Compute a stable 16-char SHA-256 fingerprint of `hatch_sess` without exposing
 * raw cookie values. Accepts either a Cookie header or JSON cookie export.
 */
export function extractMuseSessHash(rawCookie) {
  if (!rawCookie) return "";
  let normalized = "";
  try {
    normalized = normalizeCookieHeaderInput(rawCookie);
  } catch {
    normalized = String(rawCookie || "");
  }
  const sessPair = parseCookiePairs(normalized).find((p) => p.name === "hatch_sess");
  if (!sessPair?.value) return "";
  return createHash("sha256").update(sessPair.value).digest("hex").slice(0, 16);
}

/**
 * Return true when `url` points to a persisted Muse conversation thread
 * (`https://muse.ai/thread/<id>`), excluding `/thread` and `/thread/new`.
 */
export function isMuseThreadUrl(url) {
  if (typeof url !== "string" || !url.trim()) return false;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== "muse.ai" && host !== "www.muse.ai") return false;
    const match = /^\/thread\/([^/?#]+)\/?$/.exec(parsed.pathname);
    if (!match) return false;
    const id = decodeURIComponent(match[1]).trim();
    return Boolean(id) && id.toLowerCase() !== "new";
  } catch {
    return false;
  }
}

/** Playwright addCookies() shape for the .muse.ai domain (and __Host-* origin-locked cookies). */
export function toMuseCookies(header, cookieExpires = {}) {
  return parseCookiePairs(header).map(({ name, value }) => {
    const exp = Number(cookieExpires?.[name]);
    const expires = Number.isFinite(exp) && exp > 0 ? exp : -1;
    if (name.startsWith("__Host-")) {
      return {
        name,
        value,
        url: SITE,
        secure: true,
        httpOnly: false,
        sameSite: "Lax",
        expires,
      };
    }
    return {
      name,
      value,
      domain: ".muse.ai",
      path: "/",
      secure: true,
      httpOnly: false,
      sameSite: "Lax",
      expires,
    };
  });
}

function readSetCookies(response) {
  if (!response?.headers) return [];
  if (typeof response.headers.getSetCookie === "function") {
    const list = response.headers.getSetCookie();
    if (Array.isArray(list) && list.length > 0) return list;
  }
  if (typeof response.headers.get === "function") {
    const joined = response.headers.get("set-cookie");
    return joined ? [joined] : [];
  }
  return [];
}

function parseSetCookieLine(line) {
  const firstPair = String(line || "").split(";")[0].trim();
  const eq = firstPair.indexOf("=");
  if (eq <= 0) return null;
  return { name: firstPair.slice(0, eq).trim(), value: firstPair.slice(eq + 1).trim() };
}

function parseSetCookieExpires(line) {
  const match = String(line || "").match(/expires\s*=\s*([^;]+)/i);
  if (!match) return 0;
  const ts = Date.parse(match[1].trim());
  return Number.isFinite(ts) ? Math.floor(ts / 1000) : 0;
}

async function readJsonSafe(response) {
  try {
    if (typeof response?.text === "function") {
      const raw = await response.text();
      return raw && raw.trim() ? JSON.parse(raw) : {};
    }
    if (typeof response?.json === "function") {
      return (await response.json()) || {};
    }
  } catch {
    /* non-JSON body */
  }
  return {};
}

export function createCombinedTimeoutSignal(signal, timeoutMs, timeoutMessage = "muse.ai request timed out") {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(signal?.reason || new DOMException("Aborted", "AbortError"));
  };
  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason || new DOMException("Aborted", "AbortError"));
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  let timer = null;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      if (!controller.signal.aborted) {
        timedOut = true;
        controller.abort(new MuseWebTimeoutError(timeoutMessage));
      }
    }, timeoutMs);
    timer.unref?.();
  }

  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut && !signal?.aborted,
    cleanup: () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener?.("abort", onParentAbort);
    },
  };
}

/**
 * Hit the session endpoint, which rotates short-lived cookies via Set-Cookie,
 * optionally wake the account's cloud workspace, and poll until the VM reaches
 * RUNNING (when `confirmVmRunning` is enabled).
 *
 * @returns {Promise<{ cookieHeader: string, jar: Object<string,string>, cookieExpires: Object<string,number>, meta: object }>}
 * @throws {MuseWebAuthError} session rejected (HTTP 401/403)
 * @throws {MuseWebUpstreamError} other non-2xx from the session endpoint
 */
export async function renewSession(
  rawCookieHeader,
  {
    wakeVm = true,
    wakeOnlyIfNotRunning = false,
    confirmVmRunning = true,
    confirmSeconds = 12,
    pollIntervalMs = 2000,
    timeoutMs = 15000,
    proxyOptions = null,
    onCookieRotated = null,
    signal,
  } = {}
) {
  let normalizedInput = String(rawCookieHeader || "");
  const trimmedInput = normalizedInput.trim();
  if (trimmedInput.startsWith("[") || trimmedInput.startsWith("{")) {
    normalizedInput = normalizeCookieHeaderInput(trimmedInput);
  }

  const initialPairs = parseCookiePairs(normalizedInput);
  const initialHeader = cookieHeaderOf(initialPairs);
  const jar = {};
  const cookieExpires = {};
  for (const { name, value } of initialPairs) {
    jar[name] = value;
  }

  const mergeResponseCookies = (res) => {
    for (const line of readSetCookies(res)) {
      const pair = parseSetCookieLine(line);
      if (pair?.value) {
        jar[pair.name] = pair.value;
        const exp = parseSetCookieExpires(line);
        if (exp > 0) {
          cookieExpires[pair.name] = exp;
        }
      }
    }
  };

  const currentJarHeader = () =>
    cookieHeaderOf(Object.entries(jar).map(([name, value]) => ({ name, value })));

  let response;
  const sessionSig = createCombinedTimeoutSignal(signal, timeoutMs, "muse.ai session endpoint timed out");
  try {
    response = await museFetch(
      SESSION_API,
      {
        headers: {
          "User-Agent": MUSE_USER_AGENT,
          Origin: SITE,
          Referer: NEW_THREAD_URL,
          Accept: "application/json",
          Cookie: currentJarHeader(),
        },
        signal: sessionSig.signal,
      },
      proxyOptions
    );
  } catch (error) {
    if (sessionSig.wasTimedOut()) {
      throw new MuseWebTimeoutError(`muse.ai session endpoint timed out after ${timeoutMs}ms`);
    }
    if (signal?.aborted) throw error;
    throw new MuseWebUpstreamError(`muse.ai session endpoint unreachable: ${error.message}`);
  } finally {
    sessionSig.cleanup();
  }

  if (response.status === 401 || response.status === 403) {
    throw new MuseWebAuthError(
      `muse.ai session rejected (HTTP ${response.status}); cookies are no longer valid`
    );
  }
  if (response.status >= 400) {
    throw new MuseWebUpstreamError(`muse.ai session endpoint returned HTTP ${response.status}`);
  }

  mergeResponseCookies(response);
  const bodyJson = await readJsonSafe(response);

  const meta = {
    session_status: bodyJson.status,
    vm_id: bodyJson.vm_id,
    vm_state: bodyJson.vm_state,
  };

  const shouldWake =
    wakeVm &&
    meta.vm_id &&
    meta.vm_state !== "DISABLED" &&
    (!wakeOnlyIfNotRunning || (meta.vm_state && meta.vm_state !== "RUNNING"));

  if (shouldWake) {
    const wakeSig = createCombinedTimeoutSignal(signal, timeoutMs, "muse.ai VM wake timed out");
    try {
      const wake = await museFetch(
        VM_WAKE_API,
        {
          method: "POST",
          headers: {
            "User-Agent": MUSE_USER_AGENT,
            Origin: SITE,
            Referer: NEW_THREAD_URL,
            "Content-Type": "application/json",
            Cookie: currentJarHeader(),
          },
          body: JSON.stringify({
            vm_id: meta.vm_id,
            retry_count: 0,
            connect_attempt_id: randomUUID(),
          }),
          signal: wakeSig.signal,
        },
        proxyOptions
      );
      mergeResponseCookies(wake);
      meta.vm_wake_ok = wake.status >= 200 && wake.status < 300;
    } catch {
      meta.vm_wake_ok = false;
    } finally {
      wakeSig.cleanup();
    }

    if (confirmVmRunning && Number(confirmSeconds) > 0 && meta.vm_state !== "RUNNING") {
      const deadline = Date.now() + Number(confirmSeconds) * 1000;
      const stepMs = Math.max(50, Number(pollIntervalMs) || 2000);
      while (Date.now() < deadline && meta.vm_state !== "RUNNING") {
        await sleepAbortable(Math.min(stepMs, Math.max(1, deadline - Date.now())), signal);
        if (Date.now() > deadline) break;
        const pollSig = createCombinedTimeoutSignal(signal, timeoutMs, "muse.ai VM poll timed out");
        try {
          const pollRes = await museFetch(
            SESSION_API,
            {
              headers: {
                "User-Agent": MUSE_USER_AGENT,
                Origin: SITE,
                Referer: NEW_THREAD_URL,
                Accept: "application/json",
                Cookie: currentJarHeader(),
              },
              signal: pollSig.signal,
            },
            proxyOptions
          );
          if (pollRes.status === 401 || pollRes.status === 403) {
            throw new MuseWebAuthError(
              `muse.ai session rejected during VM wake poll (HTTP ${pollRes.status})`
            );
          }
          if (pollRes.ok) {
            mergeResponseCookies(pollRes);
            const pollJson = await readJsonSafe(pollRes);
            if (pollJson.status !== undefined) meta.session_status = pollJson.status;
            if (pollJson.vm_state !== undefined) meta.vm_state = pollJson.vm_state;
          }
        } catch (pollErr) {
          if (pollErr instanceof MuseWebAuthError || signal?.aborted) throw pollErr;
          break;
        } finally {
          pollSig.cleanup();
        }
      }
    }
  }

  const renewedHeader = currentJarHeader();
  if (meta.session_status && meta.session_status !== "assigned") {
    meta.warning = `session status "${meta.session_status}"`;
  }

  if (
    typeof onCookieRotated === "function" &&
    renewedHeader &&
    renewedHeader !== initialHeader
  ) {
    await Promise.resolve(onCookieRotated(renewedHeader)).catch(() => {});
  }

  return { cookieHeader: renewedHeader, jar, cookieExpires, meta };
}

export { SITE, NEW_THREAD_URL, SESSION_API, VM_WAKE_API, SESSION_COOKIES, MUSE_USER_AGENT };
