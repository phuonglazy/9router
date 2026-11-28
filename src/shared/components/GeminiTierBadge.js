"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import PropTypes from "prop-types";
import {
  GEMINI_TIER_META,
  GEMINI_TIER_OPTIONS,
  resolveGeminiTierInfo,
} from "open-sse/utils/geminiTier.js";

const TIER_BADGE_CLASSES = {
  free: "border-black/15 bg-black/[0.04] text-text-muted dark:border-white/15 dark:bg-white/[0.06]",
  plus: "border-sky-500/30 bg-sky-500/10 text-sky-600 dark:text-sky-400",
  pro: "border-indigo-500/30 bg-indigo-500/10 text-indigo-600 dark:text-indigo-300",
  ultra: "border-amber-500/35 bg-amber-500/10 text-amber-600 dark:text-amber-300",
  unknown: "border-dashed border-black/20 bg-transparent text-text-muted dark:border-white/20",
};

export default function GeminiTierBadge({
  providerSpecificData,
  liveDetectedTier = null,
  onSelectTier = null,
  detecting = false,
  isDetecting = false,
  sessionExpired = false,
  disabled = false,
  size = "sm",
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [menuStyle, setMenuStyle] = useState(null);
  const btnRef = useRef(null);
  const menuRef = useRef(null);

  const isBusyDetecting = Boolean(detecting || isDetecting);
  const tierInfo = resolveGeminiTierInfo(providerSpecificData, liveDetectedTier);
  const effectiveKey = tierInfo.effectiveTier || "unknown";
  const colorClasses =
    !tierInfo.effectiveTier && sessionExpired
      ? "border-amber-500/35 bg-amber-500/10 text-amber-600 dark:text-amber-300"
      : TIER_BADGE_CLASSES[effectiveKey] || TIER_BADGE_CLASSES.unknown;
  const interactive = typeof onSelectTier === "function" && !disabled;

  const badgeText = tierInfo.effectiveTier
    ? `Gói: ${tierInfo.badgeLabel}`
    : isBusyDetecting
      ? "Đang nhận diện..."
      : "Chưa rõ gói";

  const tooltipText = tierInfo.downgradeWarning
    ? "Google báo tài khoản đang ở mức Thường (Free) — kiểm tra xem gói đã hết hạn chưa. Bấm để cập nhật."
    : !tierInfo.effectiveTier && isBusyDetecting
      ? "Đang tự động kiểm tra loại tài khoản Gemini từ Google..."
      : !tierInfo.effectiveTier && sessionExpired
        ? "Phiên Google đã hết hạn — hãy bấm Login via Browser để đăng nhập lại hoặc chọn gói thủ công."
        : !tierInfo.effectiveTier
          ? "Chưa tự nhận diện được gói từ Google (có thể cookie đã hết phiên — hãy Login via Browser lại hoặc bấm chọn gói thủ công)"
          : interactive
            ? `Loại tài khoản Gemini (${tierInfo.isManual ? "Đã gán thủ công" : "Tự nhận diện"}). Bấm để đổi gói.`
            : `Loại tài khoản Gemini: ${tierInfo.badgeLabel}`;

  const toggleMenu = (e) => {
    e.stopPropagation();
    if (!interactive || saving) return;
    if (open) {
      setOpen(false);
      return;
    }
    const rect = btnRef.current?.getBoundingClientRect();
    if (!rect) {
      setOpen(true);
      return;
    }
    const estimatedHeight = 200;
    const spaceBelow = window.innerHeight - rect.bottom;
    const flipUp = spaceBelow < estimatedHeight && rect.top > spaceBelow;
    setMenuStyle({
      position: "fixed",
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 220)),
      ...(flipUp
        ? { bottom: window.innerHeight - rect.top + 4 }
        : { top: rect.bottom + 4 }),
    });
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const handleMouseDown = (e) => {
      if (
        menuRef.current?.contains(e.target) ||
        btnRef.current?.contains(e.target)
      ) {
        return;
      }
      setOpen(false);
    };
    const handleKeyDown = (e) => {
      if (e.key === "Escape") setOpen(false);
    };
    const handleClose = () => setOpen(false);

    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", handleClose);
    document.addEventListener("scroll", handleClose, true);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", handleClose);
      document.removeEventListener("scroll", handleClose, true);
    };
  }, [open]);

  const handlePick = async (nextMode) => {
    if (!interactive || saving) return;
    setSaving(true);
    try {
      await onSelectTier(nextMode);
    } finally {
      setSaving(false);
      setOpen(false);
    }
  };

  const sizeClasses =
    size === "xs"
      ? "px-1.5 py-0.5 text-[10px]"
      : "px-2 py-0.5 text-[11px]";

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={toggleMenu}
        disabled={!interactive || saving}
        title={tooltipText}
        className={`inline-flex items-center gap-1 rounded-full border font-semibold transition-colors ${sizeClasses} ${colorClasses} ${
          tierInfo.downgradeWarning ? "ring-1 ring-amber-500/50" : ""
        } ${interactive ? "cursor-pointer hover:brightness-95" : "cursor-default"}`}
      >
        {tierInfo.downgradeWarning && (
          <span className="material-symbols-outlined text-[13px] text-amber-500">
            warning
          </span>
        )}
        {!tierInfo.effectiveTier && isBusyDetecting && (
          <span className="material-symbols-outlined text-[13px] animate-spin">
            progress_activity
          </span>
        )}
        {!tierInfo.effectiveTier && !isBusyDetecting && sessionExpired && (
          <span className="material-symbols-outlined text-[13px] text-amber-500">
            warning
          </span>
        )}
        <span>{badgeText}</span>
        {!tierInfo.isManual && tierInfo.detectedTier && (
          <span className="opacity-70 font-normal text-[10px]">(Auto)</span>
        )}
        {interactive && (
          <span className="material-symbols-outlined text-[13px] opacity-75">
            {saving ? "progress_activity" : "expand_more"}
          </span>
        )}
      </button>

      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            style={menuStyle}
            className="z-50 w-52 overflow-hidden rounded-xl border border-border bg-surface p-1 shadow-xl"
          >
            <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-text-muted">
              Loại tài khoản Gemini
            </div>
            {tierInfo.downgradeWarning && (
              <div className="mx-1.5 mb-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-600 dark:text-amber-300">
                ⚠️ Google báo tài khoản đang ở mức Thường (Free). Có thể gói đã hết hạn.
              </div>
            )}
            {GEMINI_TIER_OPTIONS.map((opt) => {
              const selected = tierInfo.mode === opt.value;
              const detectedSuffix =
                opt.value === "auto" && tierInfo.detectedTier
                  ? ` (Google: ${GEMINI_TIER_META[tierInfo.detectedTier]?.badgeLabel || tierInfo.detectedTier})`
                  : "";
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handlePick(opt.value);
                  }}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer ${
                    selected
                      ? "bg-primary/10 font-semibold text-primary"
                      : "text-text-main hover:bg-black/5 dark:hover:bg-white/5"
                  }`}
                >
                  <span className="truncate">
                    {opt.label}
                    {detectedSuffix && (
                      <span className="text-[11px] font-normal text-text-muted">
                        {detectedSuffix}
                      </span>
                    )}
                  </span>
                  {selected && (
                    <span className="material-symbols-outlined text-[15px] text-primary">
                      check
                    </span>
                  )}
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
}

GeminiTierBadge.propTypes = {
  providerSpecificData: PropTypes.object,
  liveDetectedTier: PropTypes.string,
  onSelectTier: PropTypes.func,
  detecting: PropTypes.bool,
  isDetecting: PropTypes.bool,
  sessionExpired: PropTypes.bool,
  disabled: PropTypes.bool,
  size: PropTypes.oneOf(["xs", "sm"]),
};
