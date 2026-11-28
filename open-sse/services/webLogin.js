// Interactive web login capture for web-cookie providers.
//
// Opens a persistent HEADED native Chrome/Edge window at the provider's login
// page using a per-profile directory under <DATA_DIR>/browser-profiles/ and
// connects directly over Chrome DevTools Protocol (CDP) without Playwright
// automation flags (`--enable-automation`). The user logs in by hand; we poll
// the browser via CDP (`Storage.getCookies` + `Runtime.evaluate`) until every
// required token from webLoginConfig is present, then serialize the cookie jar
// as a paste-equivalent credential.

import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import net from "node:net";
import path, { join } from "node:path";
import { getWebLoginConfig } from "./webLoginConfig.js";
import { getWritableDataDir } from "../utils/writableDataDir.js";
import { pruneProfileCaches, formatBytes } from "./browserProfileCache.js";
import { resolveSystemChromeExecutable } from "../executors/browserExecutableCheck.js";

const POLL_INTERVAL_MS = 1500;
const LOGIN_TIMEOUT_MS = 300000;
const CDP_CONNECT_TIMEOUT_MS = 15000;

// Shared browser profiles: one Google login in a profile makes every
// "Continue with Google" provider login a single click.
function profileDir(profileName) {
  return path.join(getWritableDataDir(), "browser-profiles", sanitizeProfileName(profileName));
}

function matchesDomain(cookieDomain, cookie) {
  const want = String(cookieDomain || "").replace(/^\./, "").toLowerCase();
  const host = String(cookie.domain || "").replace(/^\./, "").toLowerCase();
  return !want || host === want || host.endsWith(`.${want}`);
}

/** Direct cookie value, or the joined `.0/.1/…` chunks (NextAuth/Supabase split large values). */
function findCookieValue(jar, source) {
  for (const name of [source.name, ...(source.names || [])]) {
    if (!name) continue;
    const direct = jar.get(name);
    if (direct) return direct;
    const chunks = new Map();
    for (const [cookieName, value] of jar) {
      if (!cookieName.startsWith(`${name}.`)) continue;
      const idx = Number(cookieName.split(".").pop());
      if (Number.isInteger(idx)) chunks.set(idx, value);
    }
    const joined = [];
    for (let i = 0; chunks.has(i); i++) joined.push(chunks.get(i));
    if (joined.length) return joined.join("");
  }
  return null;
}

function matchesCookieConfig(config, cookie) {
  if (typeof config?.matchCookieDomain === "function") {
    return Boolean(config.matchCookieDomain(cookie));
  }
  if (Array.isArray(config?.cookieDomains) && config.cookieDomains.length > 0) {
    return config.cookieDomains.some((domain) => matchesDomain(domain, cookie));
  }
  return matchesDomain(config?.cookieDomain, cookie);
}

function isCookieExpired(cookie, nowMs = Date.now()) {
  const exp = cookie?.expires;
  if (typeof exp !== "number" || !Number.isFinite(exp) || exp <= 0) {
    return false;
  }
  return exp * 1000 <= nowMs;
}

function getCookieDomainSpecificity(domain) {
  const normalized = String(domain || "")
    .trim()
    .toLowerCase()
    .replace(/^\.+/, "")
    .replace(/\.+$/, "");
  if (!normalized) return 0;
  return normalized.split(".").length * 100 + normalized.length;
}

/**
 * Read the required tokens from a live browser context.
 * Returns { ready, cookieHeader, localStorageValues }.
 * Exported so the login flow can be exercised without a real browser.
 */
export async function harvest(context, config) {
  const nowMs = Date.now();
  const cookies = (await context.cookies()).filter(
    (cookie) => matchesCookieConfig(config, cookie) && !isCookieExpired(cookie, nowMs)
  );
  const jar = new Map();
  const jarSpecificity = new Map();
  for (const cookie of cookies) {
    if (!cookie?.name || !cookie?.value) continue;
    const specificity = getCookieDomainSpecificity(cookie.domain);
    const prevSpecificity = jarSpecificity.get(cookie.name) ?? -1;
    // More specific host domain (e.g. `gemini.google.com`) always wins over
    // broader parent domain (e.g. `.google.com`) for same-named cookies (OSID, __Secure-OSID).
    if (specificity < prevSpecificity) {
      continue;
    }
    if (jar.has(cookie.name)) {
      jar.delete(cookie.name);
    }
    jar.set(cookie.name, cookie.value);
    jarSpecificity.set(cookie.name, specificity);
  }
  const localStorageValues = {};
  const pages = typeof context?.pages === "function" ? context.pages() : [];
  const localStorageNames = config.tokenSources
    .filter((source) => source.type === "localStorage")
    .map((source) => source.name);

  if (localStorageNames.length > 0) {
    for (const page of pages) {
      if (localStorageValues[config.tokenSources[0]?.name]) break;
      try {
        const url = page.url();
        if (!/^https?:/.test(url)) continue;
        const found = await page.evaluate((names) => {
          const out = {};
          for (const name of names) {
            const value = window.localStorage?.getItem(name);
            if (value) out[name] = value;
          }
          return out;
        }, localStorageNames);
        if (found && typeof found === "object") {
          Object.assign(localStorageValues, found);
        }
      } catch {
        // Page may be mid-navigation; try the next page.
      }
    }
  }

  let ready = config.tokenSources.every((source) => {
    const value = source.type === "cookie"
      ? findCookieValue(jar, source)
      : (localStorageValues[source.name] || null);
    // Optional sources enrich the credential without gating completion.
    if (source.optional) return true;
    if (!value) return false;
    if (source.validateCookie) return source.validateCookie(value);
    if (source.validateToken) return source.validateToken(value);
    if (config.validateToken) return config.validateToken(value);
    if (config.validateCookie) return config.validateCookie(value);
    return true;
  });
  if (ready && typeof config.pageCheck === "function") {
    try {
      ready = Boolean(await config.pageCheck(context));
    } catch {
      ready = false;
    }
  }
  const cookieHeader = [...jar.entries()]
    .filter(([, value]) => Boolean(value))
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
  return { ready, cookieHeader, localStorageValues };
}

/**
 * Adapter that wraps a CDP connection and current page targets into the
 * `{ cookies(), pages() }` interface consumed by `harvest()` and `pageCheck()`.
 */
export function createCdpContext(cdp, getPageTargets) {
  return {
    async cookies() {
      const res = await cdp.send("Storage.getCookies");
      return Array.isArray(res?.cookies) ? res.cookies : [];
    },
    pages() {
      const targets = typeof getPageTargets === "function" ? getPageTargets() : [];
      if (!Array.isArray(targets)) return [];
      return targets
        .filter((target) => target && target.type === "page" && (target.id || target.targetId))
        .map((target) => {
          const targetId = target.id || target.targetId;
          return {
            url: () => target.url || "",
            evaluate: async (fn, arg) => {
              const attached = await cdp.send("Target.attachToTarget", {
                targetId,
                flatten: true,
              });
              const sessionId = attached?.sessionId;
              if (!sessionId) return undefined;
              try {
                const serializedArg = arg === undefined ? "" : JSON.stringify(arg);
                const expression = `(${fn.toString()})(${serializedArg})`;
                const evalRes = await cdp.send(
                  "Runtime.evaluate",
                  {
                    expression,
                    returnByValue: true,
                    awaitPromise: true,
                  },
                  sessionId
                );
                if (evalRes?.exceptionDetails) {
                  throw new Error(evalRes.exceptionDetails.text || "Runtime.evaluate failed");
                }
                return evalRes?.result?.value;
              } finally {
                await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
              }
            },
          };
        });
    },
  };
}

/**
 * Build native browser launch arguments without Playwright's `--enable-automation`.
 * Locks remote debugging strictly to 127.0.0.1.
 */
export function buildBrowserLaunchArgs({ port, dir, loginUrl, platform = process.platform }) {
  const args = [
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${dir}`,
    "--new-window",
    "--window-size=1280,840",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-default-apps",
    "--disable-popup-blocking",
    "--hide-crash-restore-bubble",
    "--remote-allow-origins=*",
    loginUrl,
  ];
  if (
    platform === "linux" &&
    typeof process.getuid === "function" &&
    process.getuid() === 0
  ) {
    args.splice(args.length - 1, 0, "--no-sandbox");
  }
  return args;
}

export function isSessionActive(status) {
  return status === "opening" || status === "waiting" || status === "running";
}

/**
 * Quote a single argument according to Windows CommandLineToArgvW rules so
 * PowerShell `Start-Process -ArgumentList <string>` never splits paths
 * containing spaces (e.g. `--user-data-dir=C:\Users\My Name\...`).
 */
export function quoteWin32Arg(arg) {
  const s = String(arg ?? "");
  if (s.length > 0 && !/[\s"]/u.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

export function formatWin32ArgumentLine(args) {
  return (Array.isArray(args) ? args : []).map(quoteWin32Arg).join(" ");
}

// providerId -> { status, startedAt, credential?, error? }
const sessions = new Map();

// One Chromium lock per profile dir: a second launch on the same persistent
// profile fails, so refuse up front with an actionable message.
const busyProfiles = new Map(); // profileName -> providerId

// Single-flight and negative-cache cooldown for headless background profile cookie refresh
const PROFILE_REFRESH_COOLDOWN_MS = 120_000;
const inFlightProfileRefreshes = new Map(); // profileName -> Promise<string|null>
const profileRefreshCooldowns = new Map(); // profileName -> expiresAtMs

export function resetProfileRefreshStateForTests() {
  inFlightProfileRefreshes.clear();
  profileRefreshCooldowns.clear();
}

export function getWebLoginStatus(providerId) {
  return sessions.get(providerId) || null;
}

/** Existing browser profiles the user can pick from (shared across providers). */
export function listWebLoginProfiles() {
  const root = path.join(getWritableDataDir(), "browser-profiles");
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "web-login")
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Delete a user-created browser profile directory (<DATA_DIR>/browser-profiles/<name>).
 * Refuses "default", invalid names, path traversal attempts, and currently active profiles.
 */
export function deleteWebLoginProfile(rawName) {
  const cleaned = String(rawName || "").trim();
  if (!cleaned || !/^[a-zA-Z0-9_-]{1,40}$/.test(cleaned)) {
    const err = new Error("Invalid profile name");
    err.status = 400;
    throw err;
  }
  if (cleaned === "default" || cleaned === "web-login") {
    const err = new Error('Cannot delete the "default" browser profile');
    err.status = 400;
    throw err;
  }
  if (busyProfiles.has(cleaned)) {
    const err = new Error(
      `Profile "${cleaned}" is currently in use — cancel the active login first`
    );
    err.status = 409;
    throw err;
  }
  const root = path.resolve(getWritableDataDir(), "browser-profiles");
  const target = path.resolve(root, cleaned);
  if (!target.startsWith(root + path.sep) || path.basename(target) !== cleaned) {
    const err = new Error("Invalid profile path");
    err.status = 400;
    throw err;
  }
  rmSync(target, { recursive: true, force: true });
  return { deleted: true, profile: cleaned, profiles: listWebLoginProfiles() };
}

export function cancelWebLogin(providerId) {
  const session = sessions.get(providerId);
  if (!session || !isSessionActive(session.status)) return false;
  session.cancelled = true;
  session.status = "cancelled";
  return true;
}

/** "default" unless the user picked/created a named profile. */
export function sanitizeProfileName(name) {
  const cleaned = String(name || "").trim().replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 40);
  return cleaned || "default";
}

export async function startWebLogin(providerId, profileName = "default", options = {}) {
  const config = getWebLoginConfig(providerId);
  if (!config) throw new Error(`No web-login config for provider "${providerId}"`);
  const existing = sessions.get(providerId);
  if (existing && isSessionActive(existing.status) && !existing.cancelled) {
    return existing;
  }
  const profile = sanitizeProfileName(profileName);
  const busyOwner = busyProfiles.get(profile);
  if (busyOwner && busyOwner !== providerId) {
    throw new Error(
      `Profile "${profile}" is already open for ${busyOwner} — finish that login first or pick another profile`
    );
  }
  if (busyOwner === providerId && existing && !existing.cancelled && isSessionActive(existing.status)) {
    return existing;
  }

  const session = {
    providerId,
    profile,
    status: "opening",
    startedAt: Date.now(),
    cancelled: false,
  };
  sessions.set(providerId, session);
  busyProfiles.set(profile, providerId);

  // Allow unit tests to skip spawning a real desktop browser while exercising state transitions.
  const runner = typeof options._runner === "function" ? options._runner : runLogin;
  runner(session, config)
    .catch((error) => {
      if (!session.cancelled) {
        session.status = "error";
        session.error = error?.message || String(error);
      }
    })
    .finally(() => {
      if (busyProfiles.get(profile) === providerId) {
        busyProfiles.delete(profile);
      }
    });
  return session;
}

// Chromium leaves Singleton* lock files when a launch is killed; a stale lock
// makes every next launch fail with "ProcessSingleton". Remove before launch & after close.
function clearStaleSingletonLocks(dir) {
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    try { rmSync(join(dir, name), { force: true }); } catch { /* best-effort */ }
  }
}

export function allocateFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function interruptibleSleep(ms, session) {
  const step = 150;
  let remaining = ms;
  while (remaining > 0) {
    if (session?.cancelled) return;
    const wait = Math.min(step, remaining);
    await new Promise((resolve) => setTimeout(resolve, wait));
    remaining -= wait;
  }
}

/**
 * On Windows, processes spawned directly by a background service/shell inherit
 * `STARTUPINFO.wShowWindow = SW_HIDE`, causing Chrome to open invisibly in the
 * background. Using PowerShell `Start-Process -WindowStyle Normal -PassThru`
 * with environment-variable argument passing forces `SW_SHOWNORMAL` while
 * avoiding command-line injection.
 */
function spawnVisibleBrowserWin32(executablePath, args) {
  return new Promise((resolve, reject) => {
    const psCommand = [
      "$ErrorActionPreference = 'Stop'",
      "$proc = Start-Process -FilePath $env:NINEROUTER_LOGIN_BIN -ArgumentList $env:NINEROUTER_LOGIN_ARGS_LINE -WindowStyle Normal -PassThru",
      "Write-Output $proc.Id",
    ].join("; ");

    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psCommand],
      {
        env: {
          ...process.env,
          NINEROUTER_LOGIN_BIN: executablePath,
          NINEROUTER_LOGIN_ARGS_LINE: formatWin32ArgumentLine(args),
        },
        windowsHide: true,
        timeout: 15000,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        const pid = Number.parseInt(String(stdout || "").trim(), 10);
        if (!Number.isInteger(pid) || pid <= 0) {
          reject(new Error(`Invalid browser PID from Start-Process: ${String(stdout || "").trim()}`));
          return;
        }
        resolve({ pid, child: null });
      }
    );
  });
}

async function spawnVisibleBrowser(executablePath, args) {
  if (process.platform === "win32") {
    try {
      return await spawnVisibleBrowserWin32(executablePath, args);
    } catch {
      const child = spawn(executablePath, args, {
        detached: false,
        windowsHide: false,
        stdio: "ignore",
      });
      child.unref();
      return { pid: child.pid || 0, child };
    }
  }
  const child = spawn(executablePath, args, {
    detached: false,
    stdio: "ignore",
  });
  child.unref();
  return { pid: child.pid || 0, child };
}

async function terminateBrowserProcess(pid, child) {
  if (process.platform === "win32" && Number.isInteger(pid) && pid > 0) {
    await new Promise((resolve) => {
      execFile(
        "taskkill",
        ["/F", "/T", "/PID", String(pid)],
        { windowsHide: true, timeout: 5000 },
        () => resolve()
      );
    });
    return;
  }
  if (child && !child.killed) {
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
  }
  if (Number.isInteger(pid) && pid > 0 && isProcessAlive(pid)) {
    try { process.kill(pid, "SIGTERM"); } catch { /* ignore */ }
  }
}

async function fetchCdpJson(url, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Connection: "close" },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForCdpEndpoint(port, session, pid) {
  const deadline = Date.now() + CDP_CONNECT_TIMEOUT_MS;
  const versionUrl = `http://127.0.0.1:${port}/json/version`;
  while (Date.now() < deadline) {
    if (session.cancelled) return null;
    const info = await fetchCdpJson(versionUrl, 1500);
    if (info && typeof info.webSocketDebuggerUrl === "string") {
      return info.webSocketDebuggerUrl;
    }
    if (pid && !isProcessAlive(pid)) {
      throw new Error(
        "Browser closed before opening debugging port — close other windows using this profile or choose a new profile"
      );
    }
    await interruptibleSleep(250, session);
  }
  throw new Error("Timed out waiting for browser window to initialize (CDP port did not respond)");
}

function attachWsListener(ws, event, handler) {
  if (typeof ws.on === "function") {
    ws.on(event, handler);
  } else if (typeof ws.addEventListener === "function") {
    ws.addEventListener(event, (ev) => {
      if (event === "message") {
        const data = ev?.data;
        if (typeof data === "string") {
          handler(data);
        } else if (Buffer.isBuffer(data)) {
          handler(data.toString("utf8"));
        } else if (data instanceof ArrayBuffer) {
          handler(Buffer.from(data).toString("utf8"));
        } else if (ArrayBuffer.isView(data)) {
          handler(Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8"));
        } else {
          handler(String(data ?? ""));
        }
      } else if (event === "error") {
        handler(ev?.error || new Error("WebSocket error"));
      } else {
        handler(ev);
      }
    });
  }
}

async function connectCdpWebSocket(wsUrl) {
  let WebSocketCtor =
    typeof globalThis.WebSocket === "function" ? globalThis.WebSocket : null;
  if (!WebSocketCtor) {
    const wsModule = await import("ws").catch(() => null);
    WebSocketCtor = wsModule?.WebSocket || wsModule?.default || null;
  }
  if (!WebSocketCtor) {
    throw new Error("No WebSocket client available in this Node.js runtime");
  }

  return new Promise((resolve, reject) => {
    const ws = new WebSocketCtor(wsUrl);
    let nextId = 0;
    let closed = false;
    const pending = new Map();

    const failAllPending = (reason) => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(reason);
      }
      pending.clear();
    };

    const connection = {
      isClosed: () => closed,
      send(method, params = {}, sessionId = undefined, timeoutMs = 8000) {
        if (closed) {
          return Promise.reject(new Error("CDP connection is closed"));
        }
        const id = ++nextId;
        const payload = { id, method, params };
        if (sessionId) payload.sessionId = sessionId;
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            rej(new Error(`CDP command timed out: ${method}`));
          }, timeoutMs);
          pending.set(id, { resolve: res, reject: rej, timer });
          try {
            ws.send(JSON.stringify(payload));
          } catch (err) {
            clearTimeout(timer);
            pending.delete(id);
            rej(err);
          }
        });
      },
      close() {
        closed = true;
        failAllPending(new Error("CDP connection closed"));
        try { ws.close(); } catch { /* ignore */ }
      },
    };

    attachWsListener(ws, "open", () => resolve(connection));
    attachWsListener(ws, "message", (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.id && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result);
          }
        }
      } catch {
        // Ignore malformed CDP event frames
      }
    });
    attachWsListener(ws, "close", () => {
      closed = true;
      failAllPending(new Error("Browser closed CDP connection"));
    });
    attachWsListener(ws, "error", (err) => {
      if (!closed && pending.size === 0) {
        closed = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

async function bringLoginTabToFront(cdp, port, loginUrl) {
  let pageTargets = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    const targets = await fetchCdpJson(`http://127.0.0.1:${port}/json/list`, 2500);
    pageTargets = Array.isArray(targets) ? targets.filter((t) => t && t.type === "page") : [];
    if (pageTargets.length > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  if (pageTargets.length === 0) {
    await cdp.send("Target.createTarget", { url: loginUrl }).catch(() => {});
    const targets = await fetchCdpJson(`http://127.0.0.1:${port}/json/list`, 2500);
    pageTargets = Array.isArray(targets) ? targets.filter((t) => t && t.type === "page") : [];
  }

  const mainTarget =
    pageTargets.find((t) => typeof t.url === "string" && t.url.startsWith("http")) ||
    pageTargets[0];
  const targetId = mainTarget?.id || mainTarget?.targetId;
  if (!targetId) return pageTargets;

  await cdp.send("Target.activateTarget", { targetId }).catch(() => {});

  const winInfo = await cdp.send("Browser.getWindowForTarget", { targetId }).catch(() => null);
  if (winInfo?.windowId) {
    await cdp
      .send("Browser.setWindowBounds", {
        windowId: winInfo.windowId,
        bounds: { windowState: "normal" },
      })
      .catch(() => {});
  }

  const attached = await cdp
    .send("Target.attachToTarget", { targetId, flatten: true })
    .catch(() => null);
  if (attached?.sessionId) {
    await cdp.send("Page.bringToFront", {}, attached.sessionId).catch(() => {});
    await cdp.send("Target.detachFromTarget", { sessionId: attached.sessionId }).catch(() => {});
  }

  return pageTargets;
}

async function runLogin(session, config) {
  const executablePath = resolveSystemChromeExecutable();
  if (!executablePath) {
    throw new Error(
      "No Chrome, Edge, Brave, or Chromium executable found — set CHROME_PATH or install Google Chrome / Microsoft Edge"
    );
  }
  const dir = profileDir(session.profile);
  mkdirSync(dir, { recursive: true });
  clearStaleSingletonLocks(dir);

  const port = await allocateFreeLoopbackPort();
  const args = buildBrowserLaunchArgs({ port, dir, loginUrl: config.loginUrl });
  const { pid, child } = await spawnVisibleBrowser(executablePath, args);

  let cdp = null;
  try {
    const wsUrl = await waitForCdpEndpoint(port, session, pid);
    if (session.cancelled || !wsUrl) {
      session.status = "cancelled";
      return;
    }

    cdp = await connectCdpWebSocket(wsUrl);
    let currentPageTargets = await bringLoginTabToFront(cdp, port, config.loginUrl);

    if (session.cancelled) {
      session.status = "cancelled";
      return;
    }
    session.status = "waiting";

    const context = createCdpContext(cdp, () => currentPageTargets);
    let missingPagePolls = 0;
    const deadline = Date.now() + LOGIN_TIMEOUT_MS;

    while (Date.now() < deadline) {
      if (session.cancelled) {
        session.status = "cancelled";
        return;
      }
      await interruptibleSleep(POLL_INTERVAL_MS, session);
      if (session.cancelled) {
        session.status = "cancelled";
        return;
      }

      if ((pid && !isProcessAlive(pid)) || cdp.isClosed()) {
        session.status = "cancelled";
        session.error = "Browser window was closed before login completed";
        return;
      }

      const list = await fetchCdpJson(`http://127.0.0.1:${port}/json/list`, 2500);
      if (!Array.isArray(list)) {
        missingPagePolls += 1;
      } else {
        const pageTargets = list.filter((t) => t && t.type === "page");
        if (pageTargets.length === 0) {
          missingPagePolls += 1;
        } else {
          missingPagePolls = 0;
          currentPageTargets = pageTargets;
        }
      }

      if (missingPagePolls >= 2) {
        session.status = "cancelled";
        session.error = "Browser window was closed before login completed";
        return;
      }
      if (missingPagePolls > 0) continue;

      let found;
      try {
        found = await harvest(context, config);
      } catch {
        continue;
      }
      if (!found?.ready) continue;

      if (config.credentialFrom !== "localStorageValue") {
        // Settle 450ms and re-harvest once before closing so freshly minted
        // background cookies (e.g. __Secure-1PSIDTS on /app load) flush into the jar.
        await interruptibleSleep(450, session);
        try {
          const settled = await harvest(context, config);
          if (settled?.ready && settled.cookieHeader) {
            found = settled;
          }
        } catch {
          // keep initial ready harvest
        }
      }

      if (config.credentialFrom === "localStorageValue") {
        const source = config.tokenSources[0];
        let val = found.localStorageValues[source.name];
        try {
          const parsed = JSON.parse(val);
          if (parsed && typeof parsed.value === "string") val = parsed.value;
        } catch {
          // not JSON, keep raw
        }
        session.credential = val;
      } else {
        session.credential = found.cookieHeader;
      }
      session.status = "success";
      return;
    }
    session.status = "timeout";
    session.error = "Login window timed out after 5 minutes — try again";
  } finally {
    if (cdp) {
      await cdp.send("Browser.close", {}, undefined, 2500).catch(() => {});
      const closeDeadline = Date.now() + 1500;
      while (pid && isProcessAlive(pid) && Date.now() < closeDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      cdp.close();
    }
    if (pid && isProcessAlive(pid)) {
      await terminateBrowserProcess(pid, child);
    }
    clearStaleSingletonLocks(dir);
    // Chrome's caches balloon far past the session data we keep; drop them
    // while the profile is closed and rebuilding is free.
    const pruned = pruneProfileCaches(dir);
    if (pruned.freedBytes > 0) {
      console.log("[webLogin] pruned", formatBytes(pruned.freedBytes), "from profile", session.profile);
    }
  }
}

/**
 * Silently open an existing `<DATA_DIR>/browser-profiles/<profile>` directory in
 * headless Chrome/Edge (`--headless=new`, `windowsHide: true`) to let the browser
 * refresh short-lived Google session cookies (`__Secure-1PSIDTS` / DBSC) without
 * showing a window or interrupting the user.
 *
 * Returns the refreshed `cookieHeader` string, or `null` if the profile directory
 * does not exist, is currently busy, or the browser profile itself is signed out.
 */
export async function refreshWebLoginProfileCookies(
  providerId,
  profileName = "default",
  options = {}
) {
  const config = getWebLoginConfig(providerId);
  if (!config) return null;

  const profile = sanitizeProfileName(profileName || "default");
  if (inFlightProfileRefreshes.has(profile)) {
    return inFlightProfileRefreshes.get(profile);
  }
  if (busyProfiles.has(profile)) {
    return null;
  }

  const cooldownUntil = profileRefreshCooldowns.get(profile) || 0;
  if (!options.force && cooldownUntil > Date.now()) {
    return null;
  }

  const checkExists =
    typeof options._existsSync === "function" ? options._existsSync : existsSync;
  const dir = profileDir(profile);
  if (!checkExists(dir)) {
    return null;
  }

  const task = (async () => {
    busyProfiles.set(profile, "__headless_refresh__");
    try {
      if (typeof options._headlessRunner === "function") {
        const res = await options._headlessRunner({ providerId, profile, dir, config });
        const header =
          typeof res === "string" && res.trim()
            ? res.trim()
            : res?.ready && typeof res.cookieHeader === "string" && res.cookieHeader.trim()
              ? res.cookieHeader.trim()
              : null;
        if (header) {
          profileRefreshCooldowns.delete(profile);
          return header;
        }
        profileRefreshCooldowns.set(profile, Date.now() + PROFILE_REFRESH_COOLDOWN_MS);
        return null;
      }

      const executablePath = resolveSystemChromeExecutable();
      if (!executablePath) return null;

      clearStaleSingletonLocks(dir);
      const port = await allocateFreeLoopbackPort();
      const args = [
        "--headless=new",
        "--disable-gpu",
        "--mute-audio",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-default-apps",
        "--hide-crash-restore-bubble",
        `--remote-debugging-port=${port}`,
        "--remote-debugging-address=127.0.0.1",
        "--remote-allow-origins=*",
        `--user-data-dir=${dir}`,
        config.loginUrl,
      ];
      if (
        process.platform === "linux" &&
        typeof process.getuid === "function" &&
        process.getuid() === 0
      ) {
        args.splice(args.length - 1, 0, "--no-sandbox");
      }

      const child = spawn(executablePath, args, {
        detached: false,
        windowsHide: true,
        stdio: "ignore",
      });
      child.unref();
      const pid = child.pid || 0;

      let cdp = null;
      try {
        const dummySession = { cancelled: false };
        const wsUrl = await waitForCdpEndpoint(port, dummySession, pid);
        if (!wsUrl) return null;

        cdp = await connectCdpWebSocket(wsUrl);
        let currentPageTargets = [];
        const context = createCdpContext(cdp, () => currentPageTargets);

        for (let attempt = 0; attempt < 8; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 750));
          if (pid && !isProcessAlive(pid)) break;
          const list = await fetchCdpJson(`http://127.0.0.1:${port}/json/list`, 2000);
          if (Array.isArray(list)) {
            currentPageTargets = list.filter((t) => t && t.type === "page");
          }
          if (currentPageTargets.length === 0) continue;

          const found = await harvest(context, config).catch(() => null);
          if (found?.ready && found.cookieHeader) {
            await new Promise((resolve) => setTimeout(resolve, 400));
            const settled = await harvest(context, config).catch(() => null);
            const finalHeader =
              settled?.ready && settled.cookieHeader
                ? settled.cookieHeader
                : found.cookieHeader;
            profileRefreshCooldowns.delete(profile);
            return finalHeader;
          }
        }

        profileRefreshCooldowns.set(profile, Date.now() + PROFILE_REFRESH_COOLDOWN_MS);
        return null;
      } finally {
        if (cdp) {
          await cdp.send("Browser.close", {}, undefined, 2000).catch(() => {});
          const closeDeadline = Date.now() + 1000;
          while (pid && isProcessAlive(pid) && Date.now() < closeDeadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          cdp.close();
        }
        if (pid && isProcessAlive(pid)) {
          await terminateBrowserProcess(pid, child);
        }
        clearStaleSingletonLocks(dir);
      }
    } catch {
      return null;
    } finally {
      if (busyProfiles.get(profile) === "__headless_refresh__") {
        busyProfiles.delete(profile);
      }
    }
  })().finally(() => {
    inFlightProfileRefreshes.delete(profile);
  });

  inFlightProfileRefreshes.set(profile, task);
  return task;
}
