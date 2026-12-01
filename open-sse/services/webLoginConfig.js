// Per-provider login-capture configs for web-cookie providers.
//
// Each entry describes how to log the user in through a real (headed) browser
// window and what to harvest afterwards — pattern of OmniRoute's
// tokenExtractionConfig: open loginUrl, poll until every required token is
// present, then turn the browser context into a connection credential.

import { isGeminiRequestCookieDomain } from "../utils/geminiCookies.js";

/** @typedef {{ type: "cookie" | "localStorage", name: string }} TokenSource */

export const WEB_LOGIN_CONFIGS = {
  "grok-web": {
    loginUrl: "https://grok.com/",
    cookieDomain: ".grok.com",
    // sso appears on login; sso-rw follows. cf_clearance/__cf_bm ride along
    // when Cloudflare challenges the fresh profile — capture them all.
    tokenSources: [{ type: "cookie", name: "sso" }],
  },
  "chatgpt-web": {
    loginUrl: "https://chatgpt.com/",
    cookieDomain: ".chatgpt.com",
    // NextAuth splits large session tokens into `.0`, `.1`, … chunks.
    tokenSources: [{ type: "cookie", name: "__Secure-next-auth.session-token" }],
  },
  "gemini-web": {
    loginUrl: "https://gemini.google.com/app",
    cookieDomain: ".google.com",
    cookieDomains: [".google.com", "gemini.google.com"],
    cookieUrls: ["https://gemini.google.com/app", "https://gemini.google.com/usage"],
    matchCookieDomain: (cookie) => isGeminiRequestCookieDomain(cookie?.domain),
    // Require both __Secure-1PSID and SAPISID/__Secure-1PAPISID (needed for
    // WebChannel SAPISIDHASH authorization) before closing the login window.
    tokenSources: [
      { type: "cookie", name: "__Secure-1PSID" },
      { type: "cookie", name: "SAPISID", names: ["__Secure-1PAPISID", "__Secure-3PAPISID"] },
      { type: "cookie", name: "__Secure-1PSIDTS", optional: true },
    ],
    pageCheck: async (context) => {
      const pages = typeof context?.pages === "function" ? context.pages() : [];
      if (!Array.isArray(pages) || pages.length === 0) return true;
      for (const page of pages) {
        try {
          const url = typeof page?.url === "function" ? page.url() : "";
          if (!/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app(?:[/?#]|$)/i.test(url)) {
            continue;
          }
          if (typeof page?.evaluate !== "function") return true;
          const signedIn = await page.evaluate(() => {
            const wiz = window.WIZ_global_data;
            if (wiz && Boolean(wiz.Lz8rbb === true || wiz.oPEP7c || wiz.SNlM0e)) return true;
            const html = document.documentElement?.innerHTML || "";
            return /"Lz8rbb"\s*:\s*true|"(?:oPEP7c|SNlM0e)"\s*:/.test(html);
          });
          if (signedIn) return true;
        } catch {
          // Page may be mid-navigation; try next tab
        }
      }
      return false;
    },
  },
  "muse-web": {
    loginUrl: "https://muse.ai/",
    cookieDomain: ".muse.ai",
    cookieUrls: ["https://muse.ai/", "https://muse.ai/thread/new"],
    // Both hatch_sess and hatch_native_auth_device are required for a bound
    // signed-in session; hatch_gw and hatch_vml rotate via /api/session.
    tokenSources: [
      { type: "cookie", name: "hatch_sess" },
      { type: "cookie", name: "hatch_native_auth_device" },
      { type: "cookie", name: "hatch_gw", optional: true },
      { type: "cookie", name: "hatch_vml", optional: true },
    ],
    pageCheck: async (context) => {
      const pages = typeof context?.pages === "function" ? context.pages() : [];
      if (!Array.isArray(pages) || pages.length === 0) return false;
      for (const page of pages) {
        try {
          const url = typeof page?.url === "function" ? page.url() : "";
          if (!/^https:\/\/(?:www\.)?muse\.ai(?:\/|$)/i.test(url)) {
            continue;
          }
          if (typeof page?.evaluate !== "function") continue;
          const assigned = await page.evaluate(async () => {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 8000);
            try {
              const res = await fetch("/api/session", {
                credentials: "include",
                cache: "no-store",
                signal: ctrl.signal,
              });
              if (!res.ok) return false;
              const body = await res.json().catch(() => null);
              return body?.status === "assigned";
            } catch {
              return false;
            } finally {
              clearTimeout(timer);
            }
          });
          if (assigned) return true;
        } catch {
          // Page may be mid-navigation; try next tab
        }
      }
      return false;
    },
  },
  // deepseek-web stores its credential in localStorage, not a cookie.
  // Stored as JSON {"value":"<base64-token>","__version":"0"} or raw token.
  "deepseek-web": {
    loginUrl: "https://chat.deepseek.com/sign_in",
    cookieDomain: ".deepseek.com",
    tokenSources: [{ type: "localStorage", name: "userToken" }],
    // The executor expects the raw token value, not a cookie header.
    credentialFrom: "localStorageValue",
    validateToken: (value) => {
      if (typeof value !== "string" || !value.trim()) return false;
      try {
        const parsed = JSON.parse(value);
        const token = typeof parsed?.value === "string" ? parsed.value : value;
        return typeof token === "string" && token.length >= 20;
      } catch {
        return value.length >= 20;
      }
    },
  },
  "uc-web": {
    loginUrl: "https://uncensored.com/",
    cookieDomain: ".uncensored.com",
    // Clerk hands every anonymous visitor a `__client` cookie, so its presence
    // alone would end the capture before the browser window even paints.
    // `__client_uat` only becomes a real timestamp once a session exists.
    tokenSources: [
      { type: "cookie", name: "__client" },
      {
        type: "cookie",
        name: "__client_uat",
        validateCookie: (value) => Number(value) > 0,
      },
    ],
  },
};

export function getWebLoginConfig(providerId) {
  return WEB_LOGIN_CONFIGS[providerId] || null;
}

export function listWebLoginProviders() {
  return Object.keys(WEB_LOGIN_CONFIGS);
}
