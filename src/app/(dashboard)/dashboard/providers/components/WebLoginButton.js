"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Button, ConfirmModal, Input, Modal } from "@/shared/components";
import { translate } from "@/i18n/runtime";

// Client mirror of open-sse/services/webLoginConfig.js keys — the server list
// stays authoritative (POST rejects anything not configured there).
export const WEB_LOGIN_PROVIDERS = new Set([
  "grok-web",
  "chatgpt-web",
  "gemini-web",
  "muse-web",
  "deepseek-web",
  "uc-web",
]);

const PROFILE_ICON_BY_NAME = {
  default: "person",
  grok: "bolt",
  work: "work",
  personal: "home",
};

const PROFILE_SUGGESTIONS = ["work", "personal", "account-2", "account-3"];

function profileIcon(name) {
  const lower = String(name).toLowerCase();
  for (const [key, icon] of Object.entries(PROFILE_ICON_BY_NAME)) {
    if (lower.includes(key)) return icon;
  }
  return "folder_shared";
}

function sanitizeProfileSlug(raw) {
  return String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
}

const STAGES = [
  { key: "opening", label: "Opening browser window", icon: "open_in_new" },
  { key: "waiting", label: "Waiting for you to log in", icon: "hourglass_top" },
  { key: "saving", label: "Saving connection", icon: "save" },
];

/**
 * "Login via browser" for web-cookie providers: opens a HEADED Chrome/Edge window
 * on a SHARED browser profile (one Google login serves every provider via
 * "Continue with Google"), polls the capture session and auto-creates the
 * connection. No cookie ever reaches this component — only status.
 */
export default function WebLoginButton({ providerId, onConnected, size = "sm" }) {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState("idle"); // idle | opening | waiting | success | cancelled | error
  const [message, setMessage] = useState("");
  const [profiles, setProfiles] = useState(["default"]);
  const [profile, setProfile] = useState("default");
  const [showNewProfileModal, setShowNewProfileModal] = useState(false);
  const [newProfileInput, setNewProfileInput] = useState("");
  const [newProfileError, setNewProfileError] = useState("");
  const [profileToDelete, setProfileToDelete] = useState(null);
  const [deletingProfile, setDeletingProfile] = useState(false);
  const [deleteProfileError, setDeleteProfileError] = useState("");
  const timerRef = useRef(null);
  const closeTimerRef = useRef(null);

  const stopPolling = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    stopPolling();
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
  }, [stopPolling]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetch("/api/providers/web-login", { cache: "no-store" })
      .then((res) => res.json())
      .then((data) => {
        if (cancelled || !Array.isArray(data.profiles)) return;
        const saved = typeof window !== "undefined" ? window.localStorage.getItem(`weblogin:profile:${providerId}`) : null;
        const list = data.profiles.includes("default") ? data.profiles : ["default", ...data.profiles];
        setProfiles(list);
        setProfile(saved && list.includes(saved) ? saved : "default");
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [open, providerId]);

  const pickProfile = useCallback((value) => {
    setProfile(value);
    if (typeof window !== "undefined") window.localStorage.setItem(`weblogin:profile:${providerId}`, value);
  }, [providerId]);

  const busy = phase === "opening" || phase === "waiting";

  const handleClose = useCallback(() => {
    if (busy || showNewProfileModal || profileToDelete) return;
    stopPolling();
    setOpen(false);
    setShowNewProfileModal(false);
    setProfileToDelete(null);
    setDeleteProfileError("");
    if (phase === "error" || phase === "cancelled") {
      setPhase("idle");
      setMessage("");
    }
  }, [busy, showNewProfileModal, profileToDelete, phase, stopPolling]);

  const poll = useCallback(() => {
    stopPolling();
    timerRef.current = setInterval(async () => {
      try {
        const res = await fetch(`/api/providers/web-login?provider=${encodeURIComponent(providerId)}`, { cache: "no-store" });
        const data = await res.json();
        if (data.status === "success") {
          stopPolling();
          setPhase("success");
          setMessage(data.email ? `${translate("Signed in as")} ${data.email}` : translate("Connection saved"));
          if (typeof onConnected === "function") onConnected();
          // Let the "signed in" line register, then close itself — the user has
          // no action left to take in this dialog.
          closeTimerRef.current = setTimeout(() => {
            setOpen(false);
            setMessage("");
          }, 1500);
        } else if (data.status === "cancelled") {
          stopPolling();
          setPhase("cancelled");
          setMessage(data.error || translate("Login was cancelled or the browser window was closed."));
        } else if (data.status === "error" || data.status === "timeout") {
          stopPolling();
          setPhase("error");
          setMessage(data.error || translate("Login failed"));
        } else if (data.status === "waiting" || data.status === "running") {
          setPhase("waiting");
          setMessage(translate("A browser window has opened — log in there, this page updates itself."));
        } else if (data.status === "opening") {
          setPhase("opening");
          setMessage(translate("Launching browser window..."));
        }
      } catch {
        // transient network hiccup — keep polling
      }
    }, 1500);
  }, [providerId, onConnected, stopPolling]);

  const handleStart = useCallback(async () => {
    setPhase("opening");
    setMessage(translate("Launching browser window..."));
    try {
      const res = await fetch("/api/providers/web-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: providerId, profile }),
      });
      const data = await res.json();
      if (!res.ok) {
        setPhase("error");
        setMessage(data.error || translate("Failed to start login"));
        return;
      }
      if (data.status === "waiting" || data.status === "running") {
        setPhase("waiting");
        setMessage(translate("A browser window has opened — log in there, this page updates itself."));
      } else {
        setPhase("opening");
        setMessage(translate("Launching browser window..."));
      }
      poll();
    } catch (error) {
      setPhase("error");
      setMessage(error?.message || translate("Failed to start login"));
    }
  }, [providerId, profile, poll]);

  const handleCancel = useCallback(() => {
    fetch(`/api/providers/web-login?provider=${encodeURIComponent(providerId)}`, { method: "DELETE" }).catch(() => {});
    stopPolling();
    setPhase("idle");
    setMessage("");
  }, [providerId, stopPolling]);

  const handleOpenNewProfile = useCallback(() => {
    setNewProfileInput("");
    setNewProfileError("");
    setShowNewProfileModal(true);
  }, []);

  const handleCloseNewProfile = useCallback(() => {
    setShowNewProfileModal(false);
    setNewProfileInput("");
    setNewProfileError("");
  }, []);

  const handleCreateProfile = useCallback(
    (e) => {
      if (e && typeof e.preventDefault === "function") e.preventDefault();
      const cleaned = sanitizeProfileSlug(newProfileInput);
      if (!cleaned) {
        setNewProfileError(translate("Please enter a valid profile name (letters, numbers, - or _)"));
        return;
      }
      if (profiles.includes(cleaned)) {
        setNewProfileError(translate("A profile with this name already exists"));
        return;
      }
      setProfiles((prev) => [...prev, cleaned]);
      pickProfile(cleaned);
      setShowNewProfileModal(false);
      setNewProfileInput("");
      setNewProfileError("");
    },
    [newProfileInput, profiles, pickProfile]
  );

  const handleConfirmDeleteProfile = useCallback(async () => {
    if (!profileToDelete || deletingProfile) return;
    setDeletingProfile(true);
    setDeleteProfileError("");
    try {
      const res = await fetch(
        `/api/providers/web-login?profile=${encodeURIComponent(profileToDelete)}`,
        { method: "DELETE" }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setDeleteProfileError(data.error || translate("Failed to delete browser profile"));
        return;
      }
      const deletedName = profileToDelete;
      setProfiles((prev) => {
        const next = prev.filter((item) => item !== deletedName);
        return next.includes("default") ? next : ["default", ...next];
      });
      if (profile === deletedName) {
        pickProfile("default");
      }
      setProfileToDelete(null);
    } catch (error) {
      setDeleteProfileError(error?.message || translate("Failed to delete browser profile"));
    } finally {
      setDeletingProfile(false);
    }
  }, [profileToDelete, deletingProfile, profile, pickProfile]);

  const sanitizedPreview = sanitizeProfileSlug(newProfileInput);
  const availableSuggestions = PROFILE_SUGGESTIONS.filter((s) => !profiles.includes(s));
  const activeStage = phase === "opening" ? 0 : phase === "waiting" ? 1 : phase === "success" ? 2 : -1;

  const mainFooter =
    phase === "success" ? (
      <Button onClick={handleClose} icon="check">
        {translate("Done")}
      </Button>
    ) : busy ? (
      <Button onClick={handleCancel} variant="secondary" icon="close">
        {translate("Cancel Login")}
      </Button>
    ) : (
      <>
        <Button onClick={handleClose} variant="ghost" disabled={busy}>
          {translate("Close")}
        </Button>
        <Button onClick={handleStart} icon="open_in_new" className="whitespace-nowrap">
          {translate("Open Browser & Login")}
        </Button>
      </>
    );

  return (
    <>
      <Button
        size={size}
        icon={phase === "success" ? "check_circle" : "language"}
        variant="secondary"
        onClick={() => {
          setPhase("idle");
          setMessage("");
          setOpen(true);
        }}
        title={translate("Open a browser window, log in by hand — the cookie is captured automatically")}
      >
        {phase === "success" ? translate("Connected") : translate("Login via Browser")}
      </Button>

      <Modal
        isOpen={open}
        onClose={handleClose}
        title={translate("Login via Browser")}
        size="md"
        footer={mainFooter}
      >
        <div className="flex flex-col gap-4">
          <p className="text-xs leading-relaxed text-text-muted">
            {translate(
              "A Chrome or Edge window opens on a shared browser profile. Log in there — the session is captured automatically. One Google login in a profile makes every other provider a single “Continue with Google” click."
            )}
          </p>

          <div>
            <div className="mb-2.5 flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider text-text-muted">
                {translate("Browser profile")}
              </span>
              <button
                type="button"
                onClick={handleOpenNewProfile}
                disabled={busy}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-brand-500 hover:bg-brand-500/10 transition-colors disabled:opacity-50 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[15px]">add</span>
                {translate("New profile")}
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {profiles.map((name) => {
                const selected = name === profile;
                const canDelete = name !== "default";
                return (
                  <div
                    key={name}
                    className={`flex items-center rounded-[10px] border transition-all ${
                      selected
                        ? "border-brand-500 bg-brand-500/10 text-text-main ring-1 ring-brand-500/30"
                        : "border-border bg-surface-2/60 text-text-main hover:border-text-muted/40 hover:bg-surface-2"
                    }`}
                  >
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => pickProfile(name)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2.5 text-left text-sm focus:outline-none disabled:opacity-50 cursor-pointer"
                    >
                      <span
                        className={`material-symbols-outlined text-[18px] ${
                          selected ? "text-brand-500" : "text-text-muted"
                        }`}
                      >
                        {profileIcon(name)}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
                      {selected && (
                        <span className="material-symbols-outlined text-[16px] text-brand-500">
                          check_circle
                        </span>
                      )}
                    </button>
                    {canDelete && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={(e) => {
                          e.stopPropagation();
                          setDeleteProfileError("");
                          setProfileToDelete(name);
                        }}
                        title={translate("Delete profile")}
                        aria-label={`${translate("Delete profile")} ${name}`}
                        className="mr-1.5 inline-flex items-center justify-center rounded-md p-1.5 text-text-muted hover:bg-red-500/10 hover:text-red-500 transition-colors focus:outline-none disabled:opacity-50 cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[16px]">delete</span>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {phase !== "idle" && (
            <div className="rounded-[10px] border border-border bg-surface-2/50 p-3.5">
              {phase === "success" ? (
                <div className="flex items-center gap-2 text-sm font-medium text-emerald-500">
                  <span className="material-symbols-outlined text-[18px]">check_circle</span>
                  {message || translate("Connection saved")}
                </div>
              ) : phase === "cancelled" ? (
                <div className="flex flex-col gap-1">
                  <div className="flex items-center gap-2 text-sm font-medium text-amber-500">
                    <span className="material-symbols-outlined text-[18px]">info</span>
                    {translate("Login cancelled")}
                  </div>
                  {message && <p className="pl-6 text-xs text-text-muted break-words">{message}</p>}
                </div>
              ) : phase === "error" ? (
                <div className="flex flex-col gap-1">
                  <div className="flex items-center gap-2 text-sm font-medium text-red-500">
                    <span className="material-symbols-outlined text-[18px]">error</span>
                    {translate("Login failed")}
                  </div>
                  {message && <p className="pl-6 text-xs text-red-400 break-words">{message}</p>}
                </div>
              ) : (
                <ol className="flex flex-col gap-2">
                  {STAGES.map((stage, index) => {
                    const done = index < activeStage;
                    const active = index === activeStage;
                    return (
                      <li
                        key={stage.key}
                        className={`flex items-center gap-2 text-sm ${
                          done
                            ? "text-emerald-500"
                            : active
                              ? "text-brand-500 font-medium"
                              : "text-text-muted opacity-50"
                        }`}
                      >
                        <span className={`material-symbols-outlined text-[18px] ${active ? "animate-pulse" : ""}`}>
                          {done ? "check_circle" : stage.icon}
                        </span>
                        {translate(stage.label)}
                      </li>
                    );
                  })}
                  {message && <li className="pl-6 text-xs text-text-muted">{message}</li>}
                </ol>
              )}
            </div>
          )}
        </div>
      </Modal>

      <Modal
        isOpen={showNewProfileModal}
        onClose={handleCloseNewProfile}
        title={translate("New Browser Profile")}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={handleCloseNewProfile}>
              {translate("Cancel")}
            </Button>
            <Button
              onClick={handleCreateProfile}
              icon="add"
              disabled={!sanitizedPreview}
            >
              {translate("Create Profile")}
            </Button>
          </>
        }
      >
        <form onSubmit={handleCreateProfile} className="flex flex-col gap-3.5">
          <p className="text-xs leading-relaxed text-text-muted">
            {translate(
              "Each profile uses an isolated browser folder so you can keep multiple Google accounts signed in simultaneously."
            )}
          </p>

          <Input
            label={translate("Profile name")}
            icon="folder_shared"
            placeholder={translate("e.g. work, personal, account-2")}
            value={newProfileInput}
            onChange={(e) => {
              setNewProfileInput(e.target.value);
              if (newProfileError) setNewProfileError("");
            }}
            error={newProfileError}
            autoFocus
            maxLength={40}
          />

          {sanitizedPreview && (
            <div className="flex items-center gap-1.5 text-xs text-text-muted">
              <span className="material-symbols-outlined text-[14px]">folder</span>
              <span>{translate("Profile ID:")}</span>
              <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-text-main">
                {sanitizedPreview}
              </code>
            </div>
          )}

          {availableSuggestions.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <span className="text-[11px] font-medium uppercase tracking-wider text-text-muted">
                {translate("Quick suggestions")}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {availableSuggestions.map((item) => (
                  <button
                    key={item}
                    type="button"
                    onClick={() => {
                      setNewProfileInput(item);
                      setNewProfileError("");
                    }}
                    className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-2/70 px-2.5 py-1 text-xs text-text-main hover:border-brand-500 hover:bg-brand-500/10 hover:text-brand-500 transition-colors cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[13px]">{profileIcon(item)}</span>
                    {item}
                  </button>
                ))}
              </div>
            </div>
          )}
        </form>
      </Modal>

      <ConfirmModal
        isOpen={Boolean(profileToDelete)}
        onClose={() => {
          if (!deletingProfile) {
            setProfileToDelete(null);
            setDeleteProfileError("");
          }
        }}
        onConfirm={handleConfirmDeleteProfile}
        title={translate("Delete Browser Profile")}
        message={
          deleteProfileError
            ? `${translate("Delete browser profile")} "${profileToDelete}"? (${deleteProfileError})`
            : `${translate("Are you sure you want to delete browser profile")} "${profileToDelete}"? ${translate("Its local browser data will be removed, while already saved provider connections remain intact.")}`
        }
        confirmText={translate("Delete")}
        cancelText={translate("Cancel")}
        variant="danger"
        loading={deletingProfile}
      />
    </>
  );
}

WebLoginButton.propTypes = {
  providerId: PropTypes.string.isRequired,
  onConnected: PropTypes.func,
  size: PropTypes.oneOf(["sm", "md", "lg"]),
};
