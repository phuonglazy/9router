// Gemini Web account tier normalization, Google subscription inference,
// and manual vs auto display resolution (with downgrade warning).

export const GEMINI_TIERS = ["free", "plus", "pro", "ultra"];
export const GEMINI_TIER_MODES = ["auto", "free", "plus", "pro", "ultra"];

export const GEMINI_TIER_META = {
  auto: {
    value: "auto",
    label: "Auto (Tự nhận diện)",
    badgeLabel: "Auto",
    planTitle: "Gemini Web",
  },
  free: {
    value: "free",
    label: "Thường (Free)",
    badgeLabel: "Thường",
    planTitle: "Gemini Free",
  },
  plus: {
    value: "plus",
    label: "Plus",
    badgeLabel: "Plus",
    planTitle: "Gemini Plus",
  },
  pro: {
    value: "pro",
    label: "Pro",
    badgeLabel: "Pro",
    planTitle: "Gemini Pro",
  },
  ultra: {
    value: "ultra",
    label: "Ultra",
    badgeLabel: "Ultra",
    planTitle: "Gemini Ultra",
  },
};

export const GEMINI_TIER_OPTIONS = GEMINI_TIER_MODES.map((key) => GEMINI_TIER_META[key]);

/**
 * Normalize user input for `geminiTier`.
 * Returns one of `"auto" | "free" | "plus" | "pro" | "ultra"`, or `null` if invalid.
 */
export function normalizeGeminiTierInput(raw) {
  if (raw === undefined || raw === null || raw === "") return "auto";
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (!lower) return "auto";
  if (lower === "thuong" || lower === "thường" || lower === "standard") {
    return "free";
  }
  if (GEMINI_TIER_MODES.includes(lower)) {
    return lower;
  }
  return null;
}

/**
 * Infer the account's actual Gemini subscription tier from Google's
 * `UsagePageQuery` GraphQL payload (`subscriptionTier`, `featureGates`)
 * or `otAQ7b` `accountStatus`.
 *
 * @returns {"free" | "plus" | "pro" | "ultra" | null}
 */
export function mapGoogleSubscriptionTier({
  subscriptionTier = null,
  featureGates = null,
  accountStatus = null,
} = {}) {
  const sub = String(subscriptionTier || "")
    .trim()
    .toUpperCase();

  if (sub === "TIER2" || sub === "TIER_NEON" || sub.includes("ULTRA")) {
    return "ultra";
  }
  if (sub === "TIER1" || sub === "PRO") {
    return "pro";
  }
  if (sub === "TIER_HELIUM" || sub.includes("HELIUM") || sub === "PLUS") {
    return "plus";
  }
  if (sub === "FREE" || sub === "TIER_FREE" || sub === "UNSPECIFIED") {
    return "free";
  }

  if (featureGates && typeof featureGates === "object") {
    if (featureGates.canSeeHeliumToTier1Upsell === true) {
      return "plus";
    }
    if (
      featureGates.canUpgradeToTier2Subscription === true &&
      featureGates.canUpgradeToTier1Subscription === false
    ) {
      return "pro";
    }
    if (
      featureGates.canUpgradeToTier1Subscription === true &&
      featureGates.canUpgradeToTierHeliumSubscription === true
    ) {
      return "free";
    }
  }

  if (accountStatus === 1016) {
    return "free";
  }

  return null;
}

/**
 * Resolve effective tier display state and detect potential subscription expiration
 * (when user manually tagged `plus`/`pro`/`ultra` but Google reports `free`).
 */
export function resolveGeminiTierInfo(providerSpecificData = {}, liveDetectedTier = null) {
  const psd =
    providerSpecificData && typeof providerSpecificData === "object"
      ? providerSpecificData
      : {};

  const rawManual = normalizeGeminiTierInput(psd.geminiTier);
  const manualTier = GEMINI_TIERS.includes(rawManual) ? rawManual : null;

  const rawDetected = normalizeGeminiTierInput(liveDetectedTier || psd.detectedGeminiTier);
  const detectedTier = GEMINI_TIERS.includes(rawDetected) ? rawDetected : null;

  const effectiveTier = manualTier || detectedTier || null;
  const mode = manualTier ? manualTier : "auto";
  const isManual = Boolean(manualTier);
  const downgradeWarning = Boolean(
    manualTier && manualTier !== "free" && detectedTier === "free"
  );

  const meta = effectiveTier ? GEMINI_TIER_META[effectiveTier] : GEMINI_TIER_META.auto;

  return {
    mode,
    manualTier,
    detectedTier,
    effectiveTier,
    isManual,
    downgradeWarning,
    badgeLabel: meta.badgeLabel,
    planTitle: effectiveTier ? meta.planTitle : "Gemini Web",
  };
}
