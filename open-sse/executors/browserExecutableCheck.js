import { existsSync } from "node:fs";
import { join } from "node:path";

// Shared classification for browser-backed executors: distinguishes a missing Playwright
// Chromium binary (`chromium.launch: Executable doesn't exist at ...`) from a transient
// upstream fault. This is a host/config problem, not something a retry loop can fix, so
// executors must NOT surface it as a plain retryable 5xx (which marks the account
// unavailable / trips the provider circuit breaker).
export function isMissingBrowserExecutable(message) {
  if (!message) return false;
  const lower = message.toLowerCase();
  return (
    lower.includes("executable doesn't exist") ||
    lower.includes("executablenotfound") ||
    lower.includes("playwright install") ||
    (lower.includes("chromium") && lower.includes("download"))
  );
}

/**
 * System Chrome / Edge / Brave / Chromium path, or null to let Playwright use its own Chromium.
 * Reusing an installed Chromium-based browser avoids the ~360 MB `playwright-core install chromium`
 * and enables native CDP login without automation flags.
 */
export function resolveSystemChromeExecutable(env = process.env, checkExists = existsSync) {
  const candidates = [
    env.NINEROUTER_BROWSER_BIN,
    env.CHROME_PATH,
    // macOS
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    // Linux
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/opt/google/chrome/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/brave-browser",
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
    // Windows — Google Chrome
    ...(env.PROGRAMFILES ? [join(env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe")] : []),
    ...(env["PROGRAMFILES(X86)"] ? [join(env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe")] : []),
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")] : []),
    // Windows — Chromium
    ...(env.PROGRAMFILES ? [join(env.PROGRAMFILES, "Chromium", "Application", "chrome.exe")] : []),
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "Chromium", "Application", "chrome.exe")] : []),
    // Windows — Brave
    ...(env.PROGRAMFILES ? [join(env.PROGRAMFILES, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")] : []),
    ...(env["PROGRAMFILES(X86)"] ? [join(env["PROGRAMFILES(X86)"], "BraveSoftware", "Brave-Browser", "Application", "brave.exe")] : []),
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")] : []),
    // Windows — Microsoft Edge (pre-installed on Windows 10/11)
    ...(env.PROGRAMFILES ? [join(env.PROGRAMFILES, "Microsoft", "Edge", "Application", "msedge.exe")] : []),
    ...(env["PROGRAMFILES(X86)"] ? [join(env["PROGRAMFILES(X86)"], "Microsoft", "Edge", "Application", "msedge.exe")] : []),
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "Microsoft", "Edge", "Application", "msedge.exe")] : []),
  ];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed && checkExists(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

/**
 * Launch Chromium, falling back to Playwright's bundled build when the
 * configured system Chrome exists but cannot start (snap wrapper, stale build).
 */
export async function launchChromiumWithFallback(chromium, options = {}) {
  const executablePath = options.executablePath;
  if (!executablePath) return chromium.launch(options);
  try {
    return await chromium.launch(options);
  } catch (error) {
    console.warn(
      `[browser] ${executablePath} failed to launch (${error?.message || error}) — retrying with Playwright's Chromium`
    );
    const { executablePath: _ignored, ...rest } = options;
    return chromium.launch(rest);
  }
}

// A headed Chromium launched on a host with no X server (Docker image, bare VPS)
// dies at launch. Host/config problem like a missing binary — not a transient upstream fault.
export function isMissingDisplay(message) {
  if (!message) return false;
  const lower = message.toLowerCase();
  return (
    lower.includes("xserver") ||
    lower.includes("x server") ||
    lower.includes("headed browser without") ||
    lower.includes("$display")
  );
}
