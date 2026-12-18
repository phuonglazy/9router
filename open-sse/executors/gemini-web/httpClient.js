// HTTP transport for Gemini Web with large header support (`maxHeaderSize: 256KB`),
// per-connection proxy routing (`ProxyAgent` / `strictProxy` / `vercelRelayUrl`),
// and isolated dispatcher mode (`isolated: true`) for the WebChannel long-poll GET.

export const GEMINI_MAX_HEADER_SIZE = 256 * 1024;
export const DEFAULT_SHARED_HEADERS_TIMEOUT_MS = 30_000;
export const DEFAULT_SHARED_BODY_TIMEOUT_MS = 60_000;
export const DEFAULT_ISOLATED_HEADERS_TIMEOUT_MS = 30_000;
export const DEFAULT_ISOLATED_CLOSE_TIMEOUT_MS = 1500;
export const ISOLATED_DISPATCHER = Symbol("geminiWebIsolatedDispatcher");

const TLS_ECDH_CURVE = process.env.NINEROUTER_TLS_ECDH_CURVE || "X25519";
const EYEBALLS_CONNECT = { autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 250 };

const sharedDirectDispatchers = new Map();
const sharedProxyDispatchers = new Map();
let customFetchForTests = null;

async function destroyDispatcherQuietly(dispatcher) {
  if (!dispatcher || typeof dispatcher !== "object") return;
  try {
    if (typeof dispatcher.destroy === "function") {
      await dispatcher.destroy();
    } else if (typeof dispatcher.close === "function") {
      await dispatcher.close();
    }
  } catch {
    /* ignore destroy/close errors */
  }
}

export function setGeminiWebFetchForTests(fn) {
  customFetchForTests = fn;
}

export function resetGeminiHttpDispatchersForTests() {
  customFetchForTests = null;
  for (const d of sharedDirectDispatchers.values()) {
    try { d.close?.(); } catch { /* ignore */ }
  }
  for (const d of sharedProxyDispatchers.values()) {
    try { d.close?.(); } catch { /* ignore */ }
  }
  sharedDirectDispatchers.clear();
  sharedProxyDispatchers.clear();
}

function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

function normalizeProxyUrl(proxyUrl) {
  const raw = normalizeString(proxyUrl);
  if (!raw) return null;
  try {
    new URL(raw);
    return raw;
  } catch {
    return `http://${raw}`;
  }
}

function shouldBypassByNoProxy(targetUrl, noProxyValue) {
  const noProxy = normalizeString(noProxyValue);
  if (!noProxy) return false;
  let hostname;
  try {
    hostname = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  const patterns = noProxy
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  return patterns.some((pattern) => {
    if (pattern === "*") return true;
    if (pattern.startsWith(".")) return hostname.endsWith(pattern) || hostname === pattern.slice(1);
    return hostname === pattern || hostname.endsWith(`.${pattern}`);
  });
}

function getEnvProxyUrl(targetUrl) {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy;
  if (shouldBypassByNoProxy(targetUrl, noProxy)) return null;
  let protocol;
  try {
    protocol = new URL(targetUrl).protocol;
  } catch {
    return null;
  }
  if (protocol === "https:") {
    return process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy || null;
  }
  return process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy || null;
}

export function resolveEffectiveProxyUrl(targetUrl, proxyOptions = null) {
  const enabled =
    proxyOptions?.enabled === true || proxyOptions?.connectionProxyEnabled === true;
  if (enabled) {
    const raw = normalizeString(proxyOptions?.url ?? proxyOptions?.connectionProxyUrl);
    if (raw) {
      const noProxy = normalizeString(proxyOptions?.noProxy ?? proxyOptions?.connectionNoProxy);
      if (noProxy && shouldBypassByNoProxy(targetUrl, noProxy)) return null;
      return normalizeProxyUrl(raw);
    }
  }
  return normalizeProxyUrl(getEnvProxyUrl(targetUrl));
}

/**
 * Build an `undici` Agent or ProxyAgent configured with `maxHeaderSize: 256 * 1024`.
 * When `isolated: true`, creates a dedicated unshared dispatcher (`connections: 1, pipelining: 0`)
 * so the WebChannel long-poll GET never shares a socket or pool with `POST AID=0`/`AID=2`.
 */
export async function createGeminiDispatcher(
  targetUrl,
  proxyOptions = null,
  {
    isolated = false,
    insecure = false,
    headersTimeout = undefined,
    bodyTimeout = undefined,
  } = {}
) {
  const { Agent, ProxyAgent } = await import("undici");
  const proxyUrl = resolveEffectiveProxyUrl(targetUrl, proxyOptions);

  const connectOpts = {
    ...EYEBALLS_CONNECT,
    ecdhCurve: TLS_ECDH_CURVE,
    ...(insecure ? { rejectUnauthorized: false } : {}),
  };

  if (proxyUrl) {
    if (isolated) {
      return new ProxyAgent({
        uri: proxyUrl,
        maxHeaderSize: GEMINI_MAX_HEADER_SIZE,
        connections: 1,
        pipelining: 0,
        bodyTimeout: bodyTimeout ?? 0,
        headersTimeout: headersTimeout ?? DEFAULT_ISOLATED_HEADERS_TIMEOUT_MS,
        connect: EYEBALLS_CONNECT,
        requestTls: {
          ecdhCurve: TLS_ECDH_CURVE,
          ...(insecure ? { rejectUnauthorized: false } : {}),
        },
      });
    }
    const key = `${proxyUrl}::${insecure ? "insecure" : "secure"}`;
    if (!sharedProxyDispatchers.has(key)) {
      if (sharedProxyDispatchers.size >= 32) {
        const oldestKey = sharedProxyDispatchers.keys().next().value;
        sharedProxyDispatchers.get(oldestKey)?.close?.().catch(() => {});
        sharedProxyDispatchers.delete(oldestKey);
      }
      sharedProxyDispatchers.set(
        key,
        new ProxyAgent({
          uri: proxyUrl,
          maxHeaderSize: GEMINI_MAX_HEADER_SIZE,
          keepAliveTimeout: 4000,
          keepAliveMaxTimeout: 4000,
          headersTimeout: headersTimeout ?? DEFAULT_SHARED_HEADERS_TIMEOUT_MS,
          bodyTimeout: bodyTimeout ?? DEFAULT_SHARED_BODY_TIMEOUT_MS,
          connect: EYEBALLS_CONNECT,
          requestTls: {
            ecdhCurve: TLS_ECDH_CURVE,
            ...(insecure ? { rejectUnauthorized: false } : {}),
          },
        })
      );
    }
    return sharedProxyDispatchers.get(key);
  }

  const proxyIntended =
    proxyOptions?.proxyPoolId ||
    proxyOptions?.enabled === true ||
    proxyOptions?.connectionProxyEnabled === true ||
    Boolean(normalizeString(proxyOptions?.url ?? proxyOptions?.connectionProxyUrl));
  if (proxyOptions?.strictProxy === true && proxyIntended) {
    throw new Error("[GeminiHttpClient] Proxy required but none resolved (strictProxy=true)");
  }

  if (isolated) {
    return new Agent({
      maxHeaderSize: GEMINI_MAX_HEADER_SIZE,
      connections: 1,
      pipelining: 0,
      bodyTimeout: bodyTimeout ?? 0,
      headersTimeout: headersTimeout ?? DEFAULT_ISOLATED_HEADERS_TIMEOUT_MS,
      connect: connectOpts,
    });
  }

  const key = `direct::${insecure ? "insecure" : "secure"}`;
  if (!sharedDirectDispatchers.has(key)) {
    sharedDirectDispatchers.set(
      key,
      new Agent({
        maxHeaderSize: GEMINI_MAX_HEADER_SIZE,
        keepAliveTimeout: 4000,
        keepAliveMaxTimeout: 4000,
        headersTimeout: headersTimeout ?? DEFAULT_SHARED_HEADERS_TIMEOUT_MS,
        bodyTimeout: bodyTimeout ?? DEFAULT_SHARED_BODY_TIMEOUT_MS,
        connect: connectOpts,
      })
    );
  }
  return sharedDirectDispatchers.get(key);
}

/**
 * Cancel the response stream (if unread/open) and forcibly destroy any attached
 * isolated dispatcher, bounded by `timeoutMs` so socket teardown never stalls.
 */
export async function closeIsolatedResponse(
  response,
  { timeoutMs = DEFAULT_ISOLATED_CLOSE_TIMEOUT_MS } = {}
) {
  if (!response || typeof response !== "object") return;
  const dispatcher = response[ISOLATED_DISPATCHER] || response._isolatedDispatcher || null;
  if (ISOLATED_DISPATCHER in response) delete response[ISOLATED_DISPATCHER];
  if ("_isolatedDispatcher" in response) delete response._isolatedDispatcher;

  const cancelBody = () => {
    try {
      const cancelFn = response?.body?.cancel;
      if (typeof cancelFn === "function") {
        return Promise.resolve(cancelFn.call(response.body)).catch(() => {});
      }
    } catch {
      /* ignore cancel errors */
    }
    return Promise.resolve();
  };

  const teardownPromise = Promise.allSettled([
    cancelBody(),
    destroyDispatcherQuietly(dispatcher),
  ]);

  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_ISOLATED_CLOSE_TIMEOUT_MS;
  let timer = null;
  try {
    await Promise.race([
      teardownPromise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, effectiveTimeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Fetch wrapper for Gemini Web requests.
 * Honours `maxHeaderSize: 256KB`, `proxyOptions` (including `strictProxy` and `vercelRelayUrl`),
 * and `options.isolated = true` for dedicated long-poll connections.
 */
export async function geminiWebFetch(url, options = {}, proxyOptions = null) {
  const targetUrl = typeof url === "string" ? url : url.toString();
  const {
    isolated = false,
    headersTimeout = undefined,
    bodyTimeout = undefined,
    ...fetchOptions
  } = options;

  if (typeof customFetchForTests === "function") {
    return customFetchForTests(targetUrl, { ...fetchOptions, isolated, maxHeaderSize: GEMINI_MAX_HEADER_SIZE }, proxyOptions);
  }

  if (typeof globalThis.fetch === "function" && globalThis.fetch.mock) {
    return globalThis.fetch(targetUrl, { ...fetchOptions, isolated, maxHeaderSize: GEMINI_MAX_HEADER_SIZE, proxyOptions });
  }

  const { fetch: undiciFetch } = await import("undici");

  const vercelRelayUrl = normalizeString(proxyOptions?.vercelRelayUrl);
  if (vercelRelayUrl) {
    const parsed = new URL(targetUrl);
    const baseHeaders =
      fetchOptions.headers instanceof Headers
        ? Object.fromEntries(fetchOptions.headers.entries())
        : { ...(fetchOptions.headers || {}) };
    const relayHeaders = {
      ...baseHeaders,
      "x-relay-target": `${parsed.protocol}//${parsed.host}`,
      "x-relay-path": `${parsed.pathname}${parsed.search}`,
    };
    const dispatcher = await createGeminiDispatcher(vercelRelayUrl, null, {
      isolated,
      headersTimeout,
      bodyTimeout,
    });
    try {
      const res = await undiciFetch(vercelRelayUrl, { ...fetchOptions, headers: relayHeaders, dispatcher });
      if (isolated && res && typeof res === "object") {
        res[ISOLATED_DISPATCHER] = dispatcher;
        res._isolatedDispatcher = dispatcher;
      }
      return res;
    } catch (err) {
      if (isolated) await destroyDispatcherQuietly(dispatcher);
      throw err;
    }
  }

  let dispatcher = null;
  try {
    dispatcher = await createGeminiDispatcher(targetUrl, proxyOptions, {
      isolated,
      headersTimeout,
      bodyTimeout,
    });
    const res = await undiciFetch(targetUrl, { ...fetchOptions, dispatcher });
    if (isolated && res && typeof res === "object") {
      res[ISOLATED_DISPATCHER] = dispatcher;
      res._isolatedDispatcher = dispatcher;
    }
    return res;
  } catch (err) {
    if (isolated && dispatcher) {
      await destroyDispatcherQuietly(dispatcher);
    }
    if (proxyOptions?.strictProxy === true) {
      throw new Error(`[GeminiHttpClient] Proxy request failed (strictProxy=true): ${err.message}`);
    }
    throw err;
  }
}
