import { describe, expect, it } from "vitest";
import {
  buildChatCurlSnippet,
  buildChatRequestPayload,
  consumeChatSseStream,
  maskApiKey,
  parseChatSseLine,
} from "../../src/app/(dashboard)/dashboard/providers/[id]/curlSnippetBuilder.js";
import {
  checkExplicitConnectionPin,
  resolveExplicitConnectionId,
} from "../../src/sse/handlers/chat.js";

function createMockSseStream(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const piece of chunks) {
        controller.enqueue(encoder.encode(piece));
      }
      controller.close();
    },
  });
}

describe("Provider API Example & Prompt Tester (cURL Snippet Builder, SSE Stream & Connection Pinning)", () => {
  describe("1. API Key Masking & Request Payload Builder", () => {
    it("masks API keys safely for on-screen display while handling short or empty keys", () => {
      expect(maskApiKey("")).toBe("");
      expect(maskApiKey(null)).toBe("");
      expect(maskApiKey("shortkey12")).toBe("shor••••");
      expect(maskApiKey("sk-9router-abcdef1234567890xyz9")).toBe("sk-9rout••••••••••••xyz9");
    });

    it("builds single-turn and multi-turn chat payloads accurately", () => {
      const single = buildChatRequestPayload({
        model: "gemini-web/gemini-4-hydrogen(high)",
        prompt: "Xin chào!",
        stream: true,
      });
      expect(single).toEqual({
        model: "gemini-web/gemini-4-hydrogen(high)",
        messages: [{ role: "user", content: "Xin chào!" }],
        stream: true,
      });

      const multi = buildChatRequestPayload({
        model: "gemini-web/gemini-4-neon",
        messages: [
          { role: "user", content: "My secret codeword is SOLAR-42." },
          { role: "assistant", content: "Got it, I will remember SOLAR-42." },
        ],
        prompt: "What is my secret codeword?",
        stream: false,
      });
      expect(multi.messages).toHaveLength(3);
      expect(multi.messages[2]).toEqual({ role: "user", content: "What is my secret codeword?" });
      expect(multi.stream).toBe(false);
    });

    it("builds multimodal content arrays for image, video, audio, and PDF attachments and abbreviates long base64 in cURL snippets", () => {
      const longB64 = "A".repeat(200);
      const payload = buildChatRequestPayload({
        model: "gemini-web/gemini-4-hydrogen",
        prompt: "Analyze all 4 attachments",
        attachments: [
          { name: "pic.png", mimeType: "image/png", dataUrl: `data:image/png;base64,${longB64}` },
          { name: "clip.mp4", mimeType: "video/mp4", dataUrl: `data:video/mp4;base64,${longB64}` },
          { name: "voice.wav", mimeType: "audio/wav", dataUrl: `data:audio/wav;base64,${longB64}` },
          { name: "doc.pdf", mimeType: "application/pdf", dataUrl: `data:application/pdf;base64,${longB64}` },
        ],
        stream: false,
      });

      expect(payload.messages).toHaveLength(1);
      expect(payload.messages[0].content).toEqual([
        { type: "text", text: "Analyze all 4 attachments" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${longB64}` } },
        { type: "video_url", video_url: { url: `data:video/mp4;base64,${longB64}` } },
        { type: "audio_url", audio_url: { url: `data:audio/wav;base64,${longB64}` } },
        { type: "file", file: { filename: "doc.pdf", file_data: `data:application/pdf;base64,${longB64}` } },
      ]);

      const snippet = buildChatCurlSnippet({
        format: "bash",
        baseUrl: "http://localhost:20129",
        apiKey: "sk-test-1234567890abcdef",
        maskKey: true,
        payload,
      });
      expect(snippet).toContain("data:image/png;base64,<BASE64_DATA>");
      expect(snippet).toContain("data:application/pdf;base64,<BASE64_DATA>");
      expect(snippet).not.toContain(longB64);
      // Original payload remains intact for live fetch()
      expect(payload.messages[0].content[1].image_url.url).toContain(longB64);
    });
  });

  describe("2. Multi-Shell cURL Snippet Generation (Bash, PowerShell, CMD)", () => {
    const samplePayload = buildChatRequestPayload({
      model: "gemini-web/gemini-4-hydrogen",
      prompt: `Xin chào! Đây là test 'nháy đơn', "nháy kép" & 100% UTF-8.`,
      stream: true,
    });
    const rawKey = "sk-9router-secret1234567890abcd";

    it("generates POSIX Bash cURL with masked key for display and raw key for copy, escaping single quotes", () => {
      const displayBash = buildChatCurlSnippet({
        format: "bash",
        baseUrl: "http://localhost:20129/",
        apiKey: rawKey,
        maskKey: true,
        payload: samplePayload,
        connectionId: "conn_acc_2",
        sessionId: "sess_1234abcd",
      });

      expect(displayBash).toContain('curl -N -X POST "http://localhost:20129/v1/chat/completions"');
      expect(displayBash).not.toContain(rawKey);
      expect(displayBash).toContain(maskApiKey(rawKey));
      expect(displayBash).toContain('-H "x-connection-id: conn_acc_2"');
      expect(displayBash).toContain('-H "x-session-id: sess_1234abcd"');
      // Single quote inside JSON is escaped as '"'"'
      expect(displayBash).toContain(`'\"'\"'nháy đơn'\"'\"'`);

      const copyBash = buildChatCurlSnippet({
        format: "bash",
        baseUrl: "http://localhost:20129",
        apiKey: rawKey,
        maskKey: false,
        payload: { ...samplePayload, stream: false },
      });
      expect(copyBash).toContain('curl -X POST "http://localhost:20129/v1/chat/completions"');
      expect(copyBash).toContain(`-H "Authorization: Bearer ${rawKey}"`);
      expect(copyBash).not.toContain("x-connection-id");
      expect(copyBash).not.toContain("x-session-id");
    });

    it("generates Windows PowerShell snippet with UTF-8 encoding and single-quote doubled escaping piped to curl.exe", () => {
      const psSnippet = buildChatCurlSnippet({
        format: "powershell",
        baseUrl: "http://localhost:20129",
        apiKey: rawKey,
        maskKey: false,
        payload: samplePayload,
        connectionId: "conn_acc_2",
        sessionId: "sess_99",
      });

      expect(psSnippet).toContain("$utf8 = [System.Text.UTF8Encoding]::new($false)");
      expect(psSnippet).toContain(
        "$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = $utf8"
      );
      expect(psSnippet).toContain("''nháy đơn''");
      expect(psSnippet).toContain('$body | curl.exe -N -X POST "http://localhost:20129/v1/chat/completions"');
      expect(psSnippet).toContain('-H "x-connection-id: conn_acc_2"');
      expect(psSnippet).toContain('-H "x-session-id: sess_99"');
      expect(psSnippet).toContain('--data-binary "@-"');
    });

    it("generates Windows CMD curl.exe snippet with double-quote and percent escaping", () => {
      const cmdSnippet = buildChatCurlSnippet({
        format: "cmd",
        baseUrl: "http://localhost:20129",
        apiKey: rawKey,
        maskKey: false,
        payload: samplePayload,
      });

      expect(cmdSnippet).toContain('curl.exe -N -X POST "http://localhost:20129/v1/chat/completions"');
      expect(cmdSnippet).toContain("100%% UTF-8");
      expect(cmdSnippet).toContain('\\"model\\":\\"gemini-web/gemini-4-hydrogen\\"');
    });
  });

  describe("3. Real-Time SSE Stream Consumer (Thinking + Content + Usage + Error)", () => {
    it("parses and aggregates reasoning_content, content, TTFT, model, and usage from SSE chunks", async () => {
      const updates = [];
      const stream = createMockSseStream([
        ": keep-alive comment\n\n",
        'data: {"id":"chatcmpl-1","model":"gemini-4-neon","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"Step 1: analyze. "},"finish_reason":null}]}\r\n\r\n',
        'data: {"id":"chatcmpl-1","model":"gemini-4-neon","choices":[{"index":0,"delta":{"reasoning_content":"Step 2: answer."},"finish_reason":null}]}\n\n',
        'data: {"id":"chatcmpl-1","model":"gemini-4-neon","choices":[{"index":0,"delta":{"content":"Hello "},"finish_reason":null}]}\n',
        'data: {"id":"chatcmpl-1","model":"gemini-4-neon","choices":[{"index":0,"delta":{"content":"world!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}\n\n',
        "data: [DONE]\n\n",
      ]);

      const result = await consumeChatSseStream(stream, {
        startedAt: Date.now() - 25,
        onUpdate: (partial) => updates.push(partial),
      });

      expect(result.reasoning).toBe("Step 1: analyze. Step 2: answer.");
      expect(result.content).toBe("Hello world!");
      expect(result.model).toBe("gemini-4-neon");
      expect(result.finishReason).toBe("stop");
      expect(result.usage).toEqual({
        prompt_tokens: 12,
        completion_tokens: 8,
        total_tokens: 20,
      });
      expect(typeof result.ttftMs).toBe("number");
      expect(result.ttftMs).toBeGreaterThanOrEqual(0);
      expect(updates.length).toBe(4);
      expect(result.error).toBeNull();
    });

    it("captures mid-stream error frames gracefully", () => {
      const parsed = parseChatSseLine(
        'data: {"error":{"message":"Rate limit reached (1095)","type":"rate_limit_error"}}'
      );
      expect(parsed).toMatchObject({
        error: "Rate limit reached (1095)",
      });
    });
  });

  describe("4. Deterministic Connection Pinning via x-connection-id Header", () => {
    it("extracts x-connection-id from Request headers or raw request object", () => {
      const req = new Request("http://localhost:20129/v1/chat/completions", {
        method: "POST",
        headers: { "x-connection-id": "  conn_google_2  " },
      });
      expect(resolveExplicitConnectionId(req)).toBe("conn_google_2");
      expect(
        resolveExplicitConnectionId(null, { headers: { "x-connection-id": "conn_google_3" } })
      ).toBe("conn_google_3");
      expect(resolveExplicitConnectionId(null, { headers: {} })).toBeNull();
    });

    it("allows matching connectionId and blocks silent fallback to a different account when x-connection-id is pinned", async () => {
      // Matching connectionId -> null (proceed)
      const okResp = checkExplicitConnectionPin(
        "conn_target",
        { connectionId: "conn_target" },
        new Set()
      );
      expect(okResp).toBeNull();

      // Mismatched connectionId (getProviderCredentials fell back to conn_other because conn_target was inactive/cooldown)
      const mismatchResp = checkExplicitConnectionPin(
        "conn_target",
        { connectionId: "conn_other" },
        new Set()
      );
      expect(mismatchResp).toBeTruthy();
      expect(mismatchResp.status).toBe(503);
      const mismatchJson = await mismatchResp.json();
      expect(mismatchJson.error.message).toContain(
        'Pinned connection "conn_target" is unavailable, inactive, or rate-limited'
      );

      // Pinned connection already failed once (excludeConnectionIds is non-empty) -> stop immediately instead of rotating
      const retryStopResp = checkExplicitConnectionPin(
        "conn_target",
        null,
        new Set(["conn_target"]),
        { lastStatus: 429, lastError: "BardErrorInfo 1095 burst limit" }
      );
      expect(retryStopResp).toBeTruthy();
      expect(retryStopResp.status).toBe(429);
      const retryStopJson = await retryStopResp.json();
      expect(retryStopJson.error.message).toContain("BardErrorInfo 1095 burst limit");
    });
  });
});
