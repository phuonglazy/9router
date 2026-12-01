const FORWARDED = new Set(["retry-after", "x-should-retry"]);
const FORWARDED_PREFIXES = ["anthropic-ratelimit-", "x-9router-gemini-", "x-9router-muse-"];

export function upstreamResponseHeaders(headers) {
  const out = {};
  if (typeof headers?.forEach !== "function") return out;
  headers.forEach((value, name) => {
    const key = name.toLowerCase();
    if (FORWARDED.has(key) || FORWARDED_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      out[key] = value;
    }
  });
  return out;
}
