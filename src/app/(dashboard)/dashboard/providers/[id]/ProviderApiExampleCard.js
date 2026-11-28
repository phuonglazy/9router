"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Card, Button, Toggle } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { translate } from "@/i18n/runtime";
import {
  buildChatCurlSnippet,
  buildChatRequestPayload,
  consumeChatSseStream,
  maskApiKey,
} from "./curlSnippetBuilder";

const SHELL_TABS = [
  { id: "bash", label: "cURL (Bash)" },
  { id: "powershell", label: "PowerShell" },
  { id: "cmd", label: "CMD (curl.exe)" },
];

const DEFAULT_PROMPT = "Hello! Introduce yourself briefly in 2 sentences.";

function generateSessionId() {
  const rand = Math.random().toString(16).slice(2, 10);
  return `sess_${rand}`;
}

function Row({ label, children }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
      <span className="w-full text-xs font-medium text-text-muted sm:w-24 sm:shrink-0">
        {label}
      </span>
      <div className="w-full min-w-0 flex-1">{children}</div>
    </div>
  );
}

Row.propTypes = {
  label: PropTypes.node.isRequired,
  children: PropTypes.node,
};

export default function ProviderApiExampleCard({
  providerId,
  providerDisplayAlias,
  availableModels = [],
  connections = [],
  selectedModel = "",
  onSelectModel,
}) {
  const [localModel, setLocalModel] = useState("");
  const [shellFormat, setShellFormat] = useState("bash");
  const [streamEnabled, setStreamEnabled] = useState(true);
  const [keepSession, setKeepSession] = useState(providerId === "gemini-web");
  const [sessionId, setSessionId] = useState(() => generateSessionId());
  const [sessionMessages, setSessionMessages] = useState([]);
  const [prompt, setPrompt] = useState(DEFAULT_PROMPT);
  const [attachments, setAttachments] = useState([]);
  const [pinnedConnectionId, setPinnedConnectionId] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [showRawKey, setShowRawKey] = useState(false);
  const [creatingKey, setCreatingKey] = useState(false);
  const [useTunnel, setUseTunnel] = useState(false);
  const [localEndpoint] = useState(() =>
    typeof window !== "undefined" ? window.location.origin : "http://localhost:20128"
  );
  const [tunnelEndpoint, setTunnelEndpoint] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);
  const [responseTab, setResponseTab] = useState("preview"); // "preview" | "json"
  const [showReasoning, setShowReasoning] = useState(true);

  const abortControllerRef = useRef(null);
  const fileInputRef = useRef(null);
  const { copied: copiedCurl, copy: copyCurl } = useCopyToClipboard();
  const { copied: copiedRes, copy: copyRes } = useCopyToClipboard();

  useEffect(() => {
    let cancelled = false;
    fetch("/api/keys")
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return;
        const activeKeys = (d.keys || []).filter((k) => k.isActive !== false);
        const unrestricted = activeKeys.find(
          (k) =>
            (!Array.isArray(k.allowedModels) || k.allowedModels.length === 0) &&
            (!Array.isArray(k.allowedConnections) || k.allowedConnections.length === 0)
        );
        setApiKey((unrestricted || activeKeys[0])?.key || "");
      })
      .catch(() => {});

    fetch("/api/tunnel/status")
      .then((r) => r.json())
      .then((d) => {
        if (!cancelled && d?.publicUrl) {
          setTunnelEndpoint(d.publicUrl);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      abortControllerRef.current?.abort();
    };
  }, [providerId]);

  const activeConnections = useMemo(
    () => (Array.isArray(connections) ? connections.filter((c) => c && c.isActive !== false) : []),
    [connections]
  );

  const normalizedModels = useMemo(() => {
    const seen = new Set();
    const list = [];
    for (const item of availableModels) {
      if (!item) continue;
      const fullModel =
        item.fullModel ||
        (providerDisplayAlias ? `${providerDisplayAlias}/${item.id}` : item.id);
      if (!fullModel || seen.has(fullModel)) continue;
      seen.add(fullModel);
      list.push({
        id: item.id || fullModel,
        fullModel,
        label: item.name && item.name !== item.id ? `${fullModel} (${item.name})` : fullModel,
      });
    }
    return list;
  }, [availableModels, providerDisplayAlias]);

  const effectiveModel =
    selectedModel ||
    localModel ||
    normalizedModels[0]?.fullModel ||
    (providerDisplayAlias ? `${providerDisplayAlias}/` : "");

  const modelOptions = useMemo(() => {
    if (
      effectiveModel &&
      normalizedModels.length > 0 &&
      !normalizedModels.some((m) => m.fullModel === effectiveModel)
    ) {
      return [
        { id: effectiveModel, fullModel: effectiveModel, label: effectiveModel },
        ...normalizedModels,
      ];
    }
    return normalizedModels;
  }, [effectiveModel, normalizedModels]);

  const handleModelChange = useCallback(
    (nextModel) => {
      setLocalModel(nextModel);
      if (typeof onSelectModel === "function") {
        onSelectModel(nextModel);
      }
    },
    [onSelectModel]
  );

  const handleCreateDefaultKey = useCallback(async () => {
    if (creatingKey) return;
    setCreatingKey(true);
    try {
      const res = await fetch("/api/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Default Key" }),
      });
      const data = await res.json();
      const createdKey = data?.key || data?.apiKey?.key || "";
      if (res.ok && createdKey) {
        setApiKey(createdKey);
      }
    } catch {
      // ignore
    } finally {
      setCreatingKey(false);
    }
  }, [creatingKey]);

  const handleNewSession = useCallback(() => {
    abortControllerRef.current?.abort();
    setSessionId(generateSessionId());
    setSessionMessages([]);
    setAttachments([]);
    setResult(null);
    setError("");
  }, []);

  const handleFilesSelected = useCallback((e) => {
    const files = Array.from(e.target?.files || []);
    if (files.length === 0) return;
    const MAX_UI_FILE_BYTES = 20 * 1024 * 1024; // 20 MB per file

    for (const file of files) {
      if (file.size > MAX_UI_FILE_BYTES) {
        setError(`File "${file.name}" exceeds 20 MB limit.`);
        continue;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === "string" ? reader.result : "";
        if (!dataUrl) return;
        setAttachments((prev) => [
          ...prev,
          {
            id: `${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
            name: file.name,
            mimeType: file.type || "application/octet-stream",
            size: file.size,
            dataUrl,
          },
        ]);
      };
      reader.readAsDataURL(file);
    }
    if (e.target) e.target.value = "";
  }, []);

  const handleRemoveAttachment = useCallback((id) => {
    setAttachments((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const handleStop = useCallback(() => {
    abortControllerRef.current?.abort();
    setRunning(false);
  }, []);

  const endpointBase = useTunnel && tunnelEndpoint ? tunnelEndpoint : localEndpoint;
  const activeSessionHeader = keepSession ? sessionId : "";

  const requestPayload = useMemo(
    () =>
      buildChatRequestPayload({
        model: effectiveModel,
        messages: keepSession ? sessionMessages : [],
        prompt,
        attachments,
        stream: streamEnabled,
      }),
    [effectiveModel, keepSession, sessionMessages, prompt, attachments, streamEnabled]
  );

  // Screen preview masks the API key by default unless the user toggles the eye icon.
  const displaySnippet = useMemo(
    () =>
      buildChatCurlSnippet({
        format: shellFormat,
        baseUrl: endpointBase,
        apiKey,
        maskKey: !showRawKey,
        payload: requestPayload,
        connectionId: pinnedConnectionId,
        sessionId: activeSessionHeader,
      }),
    [
      shellFormat,
      endpointBase,
      apiKey,
      showRawKey,
      requestPayload,
      pinnedConnectionId,
      activeSessionHeader,
    ]
  );

  // Copy button always copies the executable command with the real API key.
  const executableSnippet = useMemo(
    () =>
      buildChatCurlSnippet({
        format: shellFormat,
        baseUrl: endpointBase,
        apiKey,
        maskKey: false,
        payload: requestPayload,
        connectionId: pinnedConnectionId,
        sessionId: activeSessionHeader,
      }),
    [shellFormat, endpointBase, apiKey, requestPayload, pinnedConnectionId, activeSessionHeader]
  );

  const handleRun = useCallback(async () => {
    const trimmedPrompt = prompt.trim();
    if ((!trimmedPrompt && attachments.length === 0) || !effectiveModel || running) return;

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setRunning(true);
    setError("");
    setResult(null);
    const startedAt = Date.now();

    try {
      const headers = { "Content-Type": "application/json" };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      if (pinnedConnectionId) headers["x-connection-id"] = pinnedConnectionId;
      if (activeSessionHeader) headers["x-session-id"] = activeSessionHeader;

      const res = await fetch("/v1/chat/completions", {
        method: "POST",
        headers,
        body: JSON.stringify(requestPayload),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        const errMsg =
          errData?.error?.message ||
          (typeof errData?.error === "string" ? errData.error : null) ||
          `HTTP ${res.status} ${res.statusText || ""}`.trim();
        setError(errMsg);
        if (errData) {
          setResult({
            content: "",
            reasoning: "",
            toolCalls: [],
            model: effectiveModel,
            usage: null,
            rawJson: errData,
            latencyMs: Date.now() - startedAt,
            ttftMs: null,
            streaming: false,
          });
        }
        return;
      }

      const servedConnectionId = res.headers.get("x-9router-connection-id") || "";
      const servedConnectionHeaderName = res.headers.get("x-9router-connection-name") || "";
      const matchedConn = servedConnectionId
        ? activeConnections.find((c) => c.id === servedConnectionId)
        : null;
      const servedConnectionLabel =
        matchedConn?.email ||
        matchedConn?.name ||
        matchedConn?.displayName ||
        servedConnectionHeaderName ||
        (servedConnectionId ? servedConnectionId.slice(0, 8) : "");

      const geminiThinkingLevel = res.headers.get("x-9router-gemini-thinking-level") || "";
      const geminiModelId = res.headers.get("x-9router-gemini-model-id") || "";
      const geminiAnsweredHeader = res.headers.get("x-9router-gemini-answered-model") || "";
      const knownGeminiModelLabels = {
        "56fdd199312815e2": "4 Hydrogen",
        e6fa609c3fa255c0: "4 Neon",
        "95a4c0abcba24364": "4 Carbon",
        "8c46e95b1a07cecc": "Auto",
        fbb127bbb056c959: "Flash",
        "5bf011840784117a": "Thinking",
        "9d8ca3786ebdfbea": "Pro",
      };
      const geminiAnsweredLabel =
        geminiAnsweredHeader ||
        (geminiModelId ? knownGeminiModelLabels[geminiModelId] || geminiModelId : "");

      const contentType = res.headers.get("content-type") || "";
      if (contentType.includes("text/event-stream") && res.body) {
        const finalStream = await consumeChatSseStream(res.body, {
          signal: controller.signal,
          startedAt,
          onUpdate: (partial) => {
            setResult({
              content: partial.content,
              reasoning: partial.reasoning,
              toolCalls: partial.toolCalls || [],
              model: partial.model || effectiveModel,
              usage: partial.usage,
              finishReason: partial.finishReason,
              ttftMs: partial.ttftMs,
              latencyMs: Date.now() - startedAt,
              connectionId: servedConnectionId,
              connectionLabel: servedConnectionLabel,
              geminiThinkingLevel,
              geminiAnsweredLabel,
              geminiModelId,
              streaming: true,
              rawJson: null,
            });
          },
        });

        const totalLatencyMs = Date.now() - startedAt;
        if (finalStream.error) {
          setError(finalStream.error);
        }

        const aggregatedJson = {
          id: finalStream.rawChunks[0]?.id || "chatcmpl-stream",
          object: "chat.completion",
          model: finalStream.model || effectiveModel,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: finalStream.content,
                ...(finalStream.reasoning ? { reasoning_content: finalStream.reasoning } : {}),
                ...(finalStream.toolCalls?.length ? { tool_calls: finalStream.toolCalls } : {}),
              },
              finish_reason: finalStream.finishReason || "stop",
            },
          ],
          ...(finalStream.usage ? { usage: finalStream.usage } : {}),
        };

        setResult({
          content: finalStream.content,
          reasoning: finalStream.reasoning,
          toolCalls: finalStream.toolCalls || [],
          model: finalStream.model || effectiveModel,
          usage: finalStream.usage,
          finishReason: finalStream.finishReason || "stop",
          ttftMs: finalStream.ttftMs,
          latencyMs: totalLatencyMs,
          connectionId: servedConnectionId,
          connectionLabel: servedConnectionLabel,
          geminiThinkingLevel,
          geminiAnsweredLabel,
          geminiModelId,
          streaming: false,
          rawJson: aggregatedJson,
        });

        if (keepSession && !finalStream.error && (finalStream.content || finalStream.toolCalls?.length)) {
          const userSummary = attachments.length > 0
            ? `${trimmedPrompt ? `${trimmedPrompt} ` : ""}[+${attachments.length} file(s): ${attachments.map((a) => a.name).join(", ")}]`
            : trimmedPrompt;
          setSessionMessages((prev) => [
            ...prev,
            { role: "user", content: userSummary },
            {
              role: "assistant",
              content:
                finalStream.content ||
                `[Tool call: ${finalStream.toolCalls.map((t) => t.function?.name).join(", ")}]`,
            },
          ]);
          setAttachments([]);
        }
      } else {
        const data = await res.json();
        const totalLatencyMs = Date.now() - startedAt;
        if (data?.error) {
          setError(
            data.error?.message ||
              (typeof data.error === "string" ? data.error : JSON.stringify(data.error))
          );
        }
        const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
        const msg = choice?.message || {};
        const content = typeof msg.content === "string" ? msg.content : "";
        const reasoning =
          typeof msg.reasoning_content === "string"
            ? msg.reasoning_content
            : typeof msg.reasoning === "string"
              ? msg.reasoning
              : "";
        const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

        setResult({
          content,
          reasoning,
          toolCalls,
          model: data?.model || effectiveModel,
          usage: data?.usage || null,
          finishReason: choice?.finish_reason || "stop",
          ttftMs: null,
          latencyMs: totalLatencyMs,
          connectionId: servedConnectionId,
          connectionLabel: servedConnectionLabel,
          geminiThinkingLevel,
          geminiAnsweredLabel,
          geminiModelId,
          streaming: false,
          rawJson: data,
        });

        if (keepSession && !data?.error && (content || toolCalls.length > 0)) {
          const userSummary = attachments.length > 0
            ? `${trimmedPrompt ? `${trimmedPrompt} ` : ""}[+${attachments.length} file(s): ${attachments.map((a) => a.name).join(", ")}]`
            : trimmedPrompt;
          setSessionMessages((prev) => [
            ...prev,
            { role: "user", content: userSummary },
            {
              role: "assistant",
              content:
                content || `[Tool call: ${toolCalls.map((t) => t.function?.name).join(", ")}]`,
            },
          ]);
          setAttachments([]);
        }
      }
    } catch (err) {
      if (err?.name === "AbortError") return;
      setError(err?.message || "Network error");
    } finally {
      setRunning(false);
    }
  }, [
    prompt,
    attachments,
    effectiveModel,
    running,
    apiKey,
    pinnedConnectionId,
    activeSessionHeader,
    requestPayload,
    keepSession,
    activeConnections,
  ]);

  const resultJsonString = useMemo(
    () => (result?.rawJson ? JSON.stringify(result.rawJson, null, 2) : ""),
    [result]
  );

  return (
    <Card>
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-[20px] text-primary">terminal</span>
            <h2 className="text-lg font-semibold">
              {translate("API Example & Prompt Tester")}
            </h2>
          </div>
          <p className="text-xs text-text-muted mt-0.5">
            {translate(
              "Test prompts live with streaming, pin a specific account, or copy ready-to-run cURL commands."
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2 rounded-lg border border-border bg-surface-2/50 px-2.5 py-1.5">
            <span className="text-xs font-medium text-text-muted">
              {translate("Keep Session")}
            </span>
            <Toggle
              checked={keepSession}
              onChange={(checked) => setKeepSession(checked)}
            />
            {keepSession && (
              <>
                <code className="rounded bg-sidebar px-1.5 py-0.5 font-mono text-[11px] text-text-muted">
                  {sessionId}
                </code>
                <button
                  type="button"
                  onClick={handleNewSession}
                  title={translate("Start a new conversation session")}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-text-muted hover:bg-sidebar hover:text-primary transition-colors cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[14px]">refresh</span>
                  {translate("New")}
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2.5">
        {/* Model selector */}
        <Row label={translate("Model")}>
          {modelOptions.length > 0 ? (
            <select
              value={effectiveModel}
              onChange={(e) => handleModelChange(e.target.value)}
              className="w-full px-3 py-1.5 text-sm border border-border rounded-lg bg-background font-mono focus:outline-none focus:border-primary"
            >
              {modelOptions.map((m) => (
                <option key={m.fullModel} value={m.fullModel}>
                  {m.label}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              value={effectiveModel}
              onChange={(e) => handleModelChange(e.target.value)}
              placeholder={`${providerDisplayAlias || providerId}/model-id`}
              className="w-full px-3 py-1.5 text-sm border border-border rounded-lg bg-background font-mono focus:outline-none focus:border-primary"
            />
          )}
        </Row>

        {/* Endpoint */}
        <Row label={translate("Endpoint")}>
          <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center">
            <span className="w-full min-w-0 flex-1 px-3 py-1.5 text-sm font-mono text-text-main bg-sidebar rounded-lg truncate">
              {endpointBase}/v1/chat/completions
            </span>
            {tunnelEndpoint && (
              <button
                type="button"
                onClick={() => setUseTunnel((v) => !v)}
                title={useTunnel ? "Using public tunnel URL" : "Using local endpoint"}
                className={`flex items-center gap-1 text-xs px-2.5 py-1.5 rounded-lg border shrink-0 transition-colors cursor-pointer ${
                  useTunnel
                    ? "border-primary/40 bg-primary/10 text-primary"
                    : "border-border text-text-muted hover:text-primary"
                }`}
              >
                <span className="material-symbols-outlined text-[14px]">wifi_tethering</span>
                Tunnel
              </button>
            )}
          </div>
        </Row>

        {/* API Key */}
        <Row label={translate("API Key")}>
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 px-3 py-1.5 text-sm font-mono text-text-main bg-sidebar rounded-lg truncate block">
              {apiKey ? (
                showRawKey ? (
                  apiKey
                ) : (
                  maskApiKey(apiKey)
                )
              ) : (
                <span className="text-text-muted italic">
                  {translate("No active API key found")}
                </span>
              )}
            </span>
            {apiKey ? (
              <button
                type="button"
                onClick={() => setShowRawKey((v) => !v)}
                title={showRawKey ? translate("Hide API Key") : translate("Show API Key")}
                className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-xs text-text-muted hover:text-primary transition-colors shrink-0 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[15px]">
                  {showRawKey ? "visibility_off" : "visibility"}
                </span>
                {showRawKey ? translate("Hide") : translate("Show")}
              </button>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                icon="add"
                onClick={handleCreateDefaultKey}
                disabled={creatingKey}
              >
                {creatingKey ? translate("Creating...") : translate("Create Default Key")}
              </Button>
            )}
          </div>
        </Row>

        {/* Connection Pinning */}
        {activeConnections.length > 0 && (
          <Row label={translate("Connection")}>
            <select
              value={pinnedConnectionId}
              onChange={(e) => setPinnedConnectionId(e.target.value)}
              className="w-full px-3 py-1.5 text-sm border border-border rounded-lg bg-background focus:outline-none focus:border-primary"
            >
              <option value="">{translate("Auto (Load balanced / Round-Robin)")}</option>
              {activeConnections.map((c) => {
                const profileTag = c.providerSpecificData?.profile;
                const planTag = c.providerSpecificData?.chatgptPlanType;
                const label = c.email || c.name || c.id.slice(0, 8);
                const extra = [
                  profileTag ? `profile: ${profileTag}` : null,
                  planTag || null,
                ]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <option key={c.id} value={c.id}>
                    {label}
                    {extra ? ` (${extra})` : ""}
                  </option>
                );
              })}
            </select>
          </Row>
        )}

        {/* Stream toggle */}
        <Row label={translate("Stream")}>
          <div className="flex items-center gap-2">
            <Toggle
              checked={streamEnabled}
              onChange={(checked) => setStreamEnabled(checked)}
            />
            <span className="text-xs text-text-muted">
              {streamEnabled
                ? translate("Enabled (SSE real-time token streaming)")
                : translate("Disabled (Wait for full JSON response)")}
            </span>
          </div>
        </Row>

        {/* Session conversation history (when Keep Session is active and turns exist) */}
        {keepSession && sessionMessages.length > 0 && (
          <Row label={translate("History")}>
            <div className="rounded-lg border border-border bg-surface-2/40 p-2.5">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-[11px] font-medium text-text-muted">
                  {Math.ceil(sessionMessages.length / 2)}{" "}
                  {Math.ceil(sessionMessages.length / 2) === 1 ? "turn" : "turns"} in session{" "}
                  <code className="font-mono">{sessionId}</code>
                </span>
                <button
                  type="button"
                  onClick={() => setSessionMessages([])}
                  className="text-[11px] text-text-muted hover:text-red-500 transition-colors cursor-pointer"
                >
                  {translate("Clear history")}
                </button>
              </div>
              <div className="max-h-32 overflow-y-auto flex flex-col gap-1.5 text-xs">
                {sessionMessages.map((m, idx) => (
                  <div
                    key={`${m.role}-${idx}`}
                    className="flex items-start gap-2 rounded bg-sidebar/70 px-2 py-1"
                  >
                    <span
                      className={`font-semibold uppercase text-[10px] mt-0.5 shrink-0 ${
                        m.role === "user" ? "text-brand-500" : "text-emerald-500"
                      }`}
                    >
                      {m.role}:
                    </span>
                    <span className="min-w-0 flex-1 line-clamp-2 break-words text-text-main">
                      {m.content}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </Row>
        )}

        {/* Prompt input + Multimodal Attachments */}
        <Row label={translate("Prompt")}>
          <div className="flex flex-col gap-2">
            <div className="relative">
              <textarea
                rows={2}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                    e.preventDefault();
                    handleRun();
                  }
                }}
                placeholder={translate("Enter a prompt to test (Ctrl+Enter to Run)...")}
                className="w-full px-3 py-2 pr-8 text-sm border border-border rounded-lg bg-background focus:outline-none focus:border-primary resize-y"
              />
              {prompt && (
                <button
                  type="button"
                  onClick={() => setPrompt("")}
                  title={translate("Clear prompt")}
                  className="absolute right-2.5 top-2.5 text-text-muted hover:text-primary transition-colors cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[15px]">close</span>
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/*,video/*,audio/*,.pdf,.txt,.md,.csv,.tsv,.json,.xml,.html,.js,.mjs,.ts,.tsx,.jsx,.py,.go,.rs,.java,.c,.cpp,.cs,.sql,.yaml,.yml,.log"
                onChange={handleFilesSelected}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-xs text-text-muted hover:text-primary hover:border-primary/40 transition-colors cursor-pointer"
                title="Attach image, video, audio, PDF, or text/code file (max 20 MB each)"
              >
                <span className="material-symbols-outlined text-[14px]">attach_file</span>
                Attach file
              </button>
              {attachments.map((att) => (
                <span
                  key={att.id}
                  className="inline-flex max-w-[240px] items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-0.5 text-[11px] text-primary"
                  title={`${att.name} (${(att.size / 1024).toFixed(1)} KB)`}
                >
                  <span className="truncate">{att.name}</span>
                  <button
                    type="button"
                    onClick={() => handleRemoveAttachment(att.id)}
                    className="ml-0.5 inline-flex items-center hover:text-red-500 cursor-pointer"
                    aria-label={`Remove ${att.name}`}
                  >
                    <span className="material-symbols-outlined text-[13px]">close</span>
                  </button>
                </span>
              ))}
            </div>
          </div>
        </Row>

        {/* Request cURL Snippet + Shell Format Tabs + Copy/Run */}
        <div className="mt-1">
          <div className="mb-1.5 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-semibold text-text-muted uppercase tracking-wider mr-1">
                {translate("Request")}
              </span>
              {SHELL_TABS.map((tab) => {
                const active = shellFormat === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setShellFormat(tab.id)}
                    className={`rounded-md px-2 py-0.5 text-xs font-medium transition-colors cursor-pointer ${
                      active
                        ? "bg-primary/15 text-primary border border-primary/30"
                        : "text-text-muted hover:text-text-main hover:bg-surface-2"
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => copyCurl(executableSnippet)}
                className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-xs text-text-muted hover:text-primary transition-colors cursor-pointer"
              >
                <span className="material-symbols-outlined text-[14px]">
                  {copiedCurl ? "check" : "content_copy"}
                </span>
                {copiedCurl ? translate("Copied!") : translate("Copy cURL")}
              </button>

              {running ? (
                <button
                  type="button"
                  onClick={handleStop}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-red-500 px-3 py-1 text-xs font-medium text-white hover:bg-red-600 transition-colors cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[14px]">stop</span>
                  {translate("Stop")}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleRun}
                  disabled={(!prompt.trim() && attachments.length === 0) || !effectiveModel}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-1 text-xs font-medium text-white hover:bg-primary/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[14px]">play_arrow</span>
                  {translate("Run")}
                </button>
              )}
            </div>
          </div>

          <pre className="bg-sidebar rounded-lg px-3 py-2.5 text-xs font-mono text-text-main overflow-x-auto whitespace-pre-wrap break-all border border-border/60">
            {displaySnippet}
          </pre>
        </div>

        {/* Error banner */}
        {error && (
          <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-500">
            <span className="material-symbols-outlined text-[16px] shrink-0 mt-0.5">error</span>
            <span className="break-words">{error}</span>
          </div>
        )}

        {/* Response viewer */}
        <div>
          <div className="mb-1.5 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-text-muted uppercase tracking-wider">
                {translate("Response")}
              </span>
              {result && (
                <>
                  <span className="text-xs text-text-muted">
                    ⚡ {result.latencyMs}ms
                    {typeof result.ttftMs === "number" ? ` (TTFT ${result.ttftMs}ms)` : ""}
                  </span>
                  {result.model && (
                    <code className="rounded bg-sidebar px-1.5 py-0.5 font-mono text-[11px] text-text-muted">
                      {result.model}
                    </code>
                  )}
                  {result.connectionLabel && (
                    <span
                      className="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary"
                      title={
                        result.connectionId
                          ? `Account: ${result.connectionLabel} (${result.connectionId})`
                          : `Account: ${result.connectionLabel}`
                      }
                    >
                      <span className="material-symbols-outlined text-[12px]">person</span>
                      Account: {result.connectionLabel}
                    </span>
                  )}
                  {result.geminiThinkingLevel && (
                    <span
                      className="inline-flex items-center gap-1 rounded bg-surface-2 px-1.5 py-0.5 text-[11px] font-medium text-text-muted border border-border/60"
                      title={`Thinking level sent to Gemini Web: ${result.geminiThinkingLevel}`}
                    >
                      <span className="material-symbols-outlined text-[12px]">psychology</span>
                      Thinking: {result.geminiThinkingLevel}
                    </span>
                  )}
                  {result.geminiAnsweredLabel && (
                    <span
                      className="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400"
                      title={
                        result.geminiModelId
                          ? `Answered model: ${result.geminiAnsweredLabel} (${result.geminiModelId})`
                          : `Answered model: ${result.geminiAnsweredLabel}`
                      }
                    >
                      <span className="material-symbols-outlined text-[12px]">verified</span>
                      Answered: {result.geminiAnsweredLabel}
                    </span>
                  )}
                  {result.usage && (
                    <span className="text-[11px] text-text-muted">
                      {result.usage.prompt_tokens ?? result.usage.input_tokens ?? 0} in /{" "}
                      {result.usage.completion_tokens ?? result.usage.output_tokens ?? 0} out
                    </span>
                  )}
                  {result.streaming && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-primary animate-pulse">
                      <span className="material-symbols-outlined text-[13px]">
                        progress_activity
                      </span>
                      {translate("Streaming...")}
                    </span>
                  )}
                </>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setResponseTab("preview")}
                className={`rounded-md px-2 py-0.5 text-xs font-medium transition-colors cursor-pointer ${
                  responseTab === "preview"
                    ? "bg-primary/15 text-primary border border-primary/30"
                    : "text-text-muted hover:text-text-main"
                }`}
              >
                {translate("Preview")}
              </button>
              <button
                type="button"
                onClick={() => setResponseTab("json")}
                className={`rounded-md px-2 py-0.5 text-xs font-medium transition-colors cursor-pointer ${
                  responseTab === "json"
                    ? "bg-primary/15 text-primary border border-primary/30"
                    : "text-text-muted hover:text-text-main"
                }`}
              >
                {translate("Raw JSON")}
              </button>
              {result && (
                <button
                  type="button"
                  onClick={() =>
                    copyRes(
                      responseTab === "json" && resultJsonString
                        ? resultJsonString
                        : result.content || resultJsonString
                    )
                  }
                  className="ml-1 inline-flex items-center gap-1 text-xs text-text-muted hover:text-primary transition-colors cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[14px]">
                    {copiedRes ? "check" : "content_copy"}
                  </span>
                  {copiedRes ? translate("Copied") : translate("Copy")}
                </button>
              )}
            </div>
          </div>

          {responseTab === "preview" ? (
            <div className="rounded-lg border border-border/60 bg-sidebar px-3.5 py-3 text-sm text-text-main">
              {!result ? (
                <p className="text-xs font-mono text-text-muted opacity-70">
                  {translate(
                    'Click "Run" (or press Ctrl+Enter in the prompt box) to test the selected model and view the response here.'
                  )}
                </p>
              ) : (
                <div className="flex flex-col gap-3">
                  {result.reasoning && (
                    <div className="rounded-lg border border-border bg-surface-2/60 p-2.5">
                      <button
                        type="button"
                        onClick={() => setShowReasoning((v) => !v)}
                        className="flex w-full items-center justify-between text-left text-xs font-medium text-text-muted hover:text-text-main cursor-pointer"
                      >
                        <span className="inline-flex items-center gap-1.5">
                          <span className="material-symbols-outlined text-[15px] text-brand-500">
                            psychology
                          </span>
                          {translate("Thinking / Reasoning")}
                        </span>
                        <span className="material-symbols-outlined text-[16px]">
                          {showReasoning ? "expand_less" : "expand_more"}
                        </span>
                      </button>
                      {showReasoning && (
                        <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-xs text-text-muted leading-relaxed">
                          {result.reasoning}
                        </pre>
                      )}
                    </div>
                  )}

                  {result.content ? (
                    <div className="whitespace-pre-wrap break-words text-sm leading-relaxed">
                      {result.content}
                    </div>
                  ) : result.toolCalls?.length > 0 ? (
                    <pre className="whitespace-pre-wrap break-all font-mono text-xs text-text-main">
                      {JSON.stringify(result.toolCalls, null, 2)}
                    </pre>
                  ) : !result.streaming ? (
                    <p className="text-xs italic text-text-muted">
                      {translate("Empty content returned — switch to Raw JSON tab for details.")}
                    </p>
                  ) : null}
                </div>
              )}
            </div>
          ) : (
            <pre className="bg-sidebar rounded-lg px-3 py-2.5 text-xs font-mono text-text-main overflow-x-auto whitespace-pre-wrap break-all border border-border/60 opacity-90">
              {resultJsonString ||
                `{\n  "id": "chatcmpl-example",\n  "object": "chat.completion",\n  "model": "${effectiveModel}",\n  "choices": [\n    {\n      "index": 0,\n      "message": {\n        "role": "assistant",\n        "content": "..."\n      },\n      "finish_reason": "stop"\n    }\n  ]\n}`}
            </pre>
          )}
        </div>
      </div>
    </Card>
  );
}

ProviderApiExampleCard.propTypes = {
  providerId: PropTypes.string.isRequired,
  providerDisplayAlias: PropTypes.string,
  availableModels: PropTypes.arrayOf(PropTypes.object),
  connections: PropTypes.arrayOf(PropTypes.object),
  selectedModel: PropTypes.string,
  onSelectModel: PropTypes.func,
};
