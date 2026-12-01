const COOKIE_ATTRIBUTE_NAMES = new Set([
  "path",
  "domain",
  "expires",
  "max-age",
  "secure",
  "httponly",
  "samesite",
  "priority",
  "partitioned",
]);

/**
 * Return true when a cookie `domain` belongs to Google (`.google.com`,
 * `gemini.google.com`, `accounts.google.com`, or regional Google domains
 * such as `.google.com.vn`, `.google.co.jp`, `.google.co.uk`, etc.).
 */
export function isGoogleCookieDomain(domain) {
  const normalized = String(domain || "")
    .trim()
    .toLowerCase()
    .replace(/^\.+/, "");
  if (!normalized) return false;
  return (
    normalized === "google.com" ||
    normalized.endsWith(".google.com") ||
    /^google\.(?:com|co)\.[a-z]{2,3}$/.test(normalized) ||
    /\.google\.(?:com|co)\.[a-z]{2,3}$/.test(normalized)
  );
}

/**
 * Return true only for cookies that a browser actually sends to
 * `https://gemini.google.com/*` per RFC 6265 (`google.com` / `.google.com`
 * and `gemini.google.com` / `.gemini.google.com`).
 * Excludes regional Google domains (`.google.com.vn`, `.google.co.jp`, ...)
 * and sibling subdomains (`accounts.google.com`, `mail.google.com`, ...).
 */
export function isGeminiRequestCookieDomain(domain) {
  const normalized = String(domain || "")
    .trim()
    .toLowerCase()
    .replace(/^\.+/, "")
    .replace(/\.+$/, "");
  return normalized === "google.com" || normalized === "gemini.google.com";
}

function setLastWins(map, name, value) {
  const cleanName = String(name || "").trim();
  const cleanValue = value === undefined || value === null ? "" : String(value).trim();
  if (!cleanName || !cleanValue) return;
  if (map.has(cleanName)) {
    map.delete(cleanName);
  }
  map.set(cleanName, cleanValue);
}

const CORE_GEMINI_AUTH_COOKIES = new Set([
  "__secure-1psid",
  "__secure-3psid",
  "__secure-1psidts",
  "__secure-3psidts",
  "__secure-1psidrts",
  "__secure-3psidrts",
  "__secure-1psidcc",
  "__secure-3psidcc",
  "sidcc",
  "osid",
  "__secure-osid",
  "compass",
]);

function normalizeDomainLabel(domain) {
  return String(domain || "")
    .trim()
    .toLowerCase()
    .replace(/^\.+/, "")
    .replace(/\.+$/, "");
}

function populateFromCookieArray(rows, map) {
  const hasExplicitDomains = rows.some(
    (item) => item && typeof item === "object" && typeof item.domain === "string" && item.domain.trim().length > 0
  );
  const sourceDomainByName = new Map();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const name = typeof row.name === "string" ? row.name.trim() : "";
    if (!name) continue;
    if (hasExplicitDomains) {
      if (!isGoogleCookieDomain(row.domain)) continue;
    } else if (row.domain !== undefined && row.domain !== null && String(row.domain).trim() !== "") {
      if (!isGoogleCookieDomain(row.domain)) continue;
    }
    if (row.value === undefined || row.value === null) continue;

    const cleanDomain = normalizeDomainLabel(row.domain);
    const prevDomain = sourceDomainByName.get(name) || "";
    const lowerName = name.toLowerCase();

    // Prevent regional domains (.google.com.vn) or sibling subdomains (accounts.google.com)
    // from clobbering core Gemini auth cookies already populated from google.com / gemini.google.com
    if (
      cleanDomain &&
      !isGeminiRequestCookieDomain(cleanDomain) &&
      isGeminiRequestCookieDomain(prevDomain) &&
      CORE_GEMINI_AUTH_COOKIES.has(lowerName)
    ) {
      continue;
    }
    // Prevent parent .google.com from overwriting a host-specific gemini.google.com cookie (e.g. OSID)
    if (cleanDomain === "google.com" && prevDomain === "gemini.google.com") {
      continue;
    }

    setLastWins(map, name, row.value);
    if (cleanDomain) {
      sourceDomainByName.set(name, cleanDomain);
    }
  }
}

function populateFromJson(raw, map) {
  let parsed = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return true; // Was intended as JSON, do not treat broken JSON as a raw token
    }
  }

  if (Array.isArray(parsed)) {
    populateFromCookieArray(parsed, map);
    return true;
  }

  if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.cookies)) {
      populateFromCookieArray(parsed.cookies, map);
      return true;
    }
    const source =
      parsed.cookies && typeof parsed.cookies === "object" && !Array.isArray(parsed.cookies)
        ? parsed.cookies
        : parsed;
    for (const [name, value] of Object.entries(source)) {
      if (typeof value === "string" && value.trim().length > 0) {
        setLastWins(map, name, value);
      }
    }
    return true;
  }

  return true;
}

/**
 * Parse a Gemini cookie input (Cookie-Editor JSON array `[...]`, JSON object `{...}`,
 * `Cookie: a=b; c=d` header string, bare `__Secure-1PSID` token, or `Map`) into
 * an ordered `Map<string, string>` where later entries override earlier ones
 * (*last-row-wins*).
 */
export function parseGeminiCookieMap(raw, cookieName = "__Secure-1PSID") {
  const map = new Map();
  if (!raw) return map;

  if (raw instanceof Map) {
    for (const [k, v] of raw.entries()) {
      setLastWins(map, k, v);
    }
    return map;
  }

  if (typeof raw === "object") {
    populateFromJson(raw, map);
    return map;
  }

  if (typeof raw !== "string") return map;
  const trimmed = raw.trim().replace(/^cookie:\s*/i, "").trim();
  if (!trimmed) return map;

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    populateFromJson(trimmed, map);
    return map;
  }

  if (!trimmed.includes("=")) {
    setLastWins(map, cookieName, trimmed);
    return map;
  }

  for (const part of trimmed.split(";")) {
    const segment = part.trim();
    if (!segment) continue;
    const eqIdx = segment.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = segment.slice(0, eqIdx).trim();
    const value = segment.slice(eqIdx + 1).trim();
    if (!name || !value) continue;
    if (COOKIE_ATTRIBUTE_NAMES.has(name.toLowerCase())) continue;
    setLastWins(map, name, value);
  }

  return map;
}

/**
 * Serialize a `Map<string, string>` or plain cookie object into a `Cookie` header string.
 */
export function serializeCookieMap(cookieMap) {
  if (!cookieMap) return "";
  const entries = cookieMap instanceof Map ? [...cookieMap.entries()] : Object.entries(cookieMap);
  return entries
    .filter(([name, value]) => Boolean(name) && value !== undefined && value !== null && String(value).trim().length > 0)
    .map(([name, value]) => `${String(name).trim()}=${String(value).trim()}`)
    .join("; ");
}

/**
 * Extract the `__Secure-1PSID` cookie value from any supported Gemini credential input.
 */
export function extractGeminiPsid(raw) {
  const map = parseGeminiCookieMap(raw);
  for (const [name, value] of map.entries()) {
    if (name.toLowerCase() === "__secure-1psid" && value) {
      return value;
    }
  }
  return "";
}

/** Normalize a pasted Gemini cookie header, bare PSID, or browser-export JSON. */
export function normalizeGeminiCookieInput(raw, cookieName = "__Secure-1PSID") {
  if (typeof raw !== "string" && !(raw instanceof Map) && (!raw || typeof raw !== "object")) {
    return "";
  }
  const map = parseGeminiCookieMap(raw, cookieName);
  return serializeCookieMap(map);
}

/**
 * Normalize a pasted Gemini credential for the connection test and make sure it
 * actually carries a non-empty `__Secure-1PSID` cookie. Strips a pasted `Cookie:`
 * header prefix. Returns `null` when no PSID is present so callers can reject
 * before any network call.
 */
export function normalizeGeminiValidationCookie(raw) {
  const map = parseGeminiCookieMap(String(raw || ""));
  let hasPsid = false;
  for (const [name, value] of map.entries()) {
    if (name.toLowerCase() === "__secure-1psid" && value.trim().length > 0) {
      hasPsid = true;
      break;
    }
  }
  if (!hasPsid) return null;
  return serializeCookieMap(map);
}
