import { createRequire } from "module";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { antigravityToOpenAIRequest } from "../../open-sse/translator/request/antigravity-to-openai.js";

const require = createRequire(import.meta.url);
const { extractModel } = require("../../src/mitm/config.js");
const { decodeBody } = require("../../src/mitm/logger.js");
const { fetchRouter } = require("../../src/mitm/handlers/base.js");

describe("MITM Antigravity gzip body & Gemini 4 tiered extraction", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("exports decodeBody from logger.js and decodes gzip payloads", () => {
    expect(typeof decodeBody).toBe("function");
    const raw = Buffer.from('{"model":"gemini-4-hydrogen-medium"}', "utf8");
    const gzipped = zlib.gzipSync(raw);
    expect(decodeBody(gzipped, "gzip").toString("utf8")).toBe(raw.toString("utf8"));
  });

  it("extracts model from gzip-compressed v1internal:streamGenerateContent payloads", () => {
    const payload = JSON.stringify({
      model: "gemini-4-hydrogen-medium",
      request: { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
    });
    const gzipped = zlib.gzipSync(Buffer.from(payload, "utf8"));
    expect(extractModel("/v1internal:streamGenerateContent?alt=sse", gzipped)).toBe(
      "gemini-4-hydrogen-medium"
    );
  });

  it.each([
    ["gemini-4-hydrogen-tiered", "xhigh", "gemini-4-hydrogen-xhigh"],
    ["gemini-4-hydrogen-tiered", "medium", "gemini-4-hydrogen-medium"],
    ["gemini-4-hydrogen-tiered", "low", "gemini-4-hydrogen-low"],
    ["gemini-4-hydrogen-tiered", undefined, "gemini-4-hydrogen-high"],
    ["gemini-4-neon-tiered", "medium", "gemini-4-neon-medium"],
    ["gemini-4-carbon-tiered", "low", "gemini-4-carbon-low"],
    ["gemini-4-argon-tiered", undefined, "gemini-4-argon-high"],
  ])("maps %s (thinkingLevel=%s) -> %s", (rawModel, thinkingLevel, expected) => {
    const body = Buffer.from(
      JSON.stringify({
        model: rawModel,
        request: {
          generationConfig: thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {},
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
        },
      }),
      "utf8"
    );
    expect(extractModel("/v1internal:streamGenerateContent?alt=sse", body)).toBe(expected);
  });

  it("strips content-encoding header in fetchRouter when forwarding decoded JSON", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await fetchRouter(
      { model: "cx/gpt-6.2-sol-high" },
      "/v1/chat/completions",
      {
        "content-encoding": "gzip",
        "content-type": "application/json",
        "x-custom": "keep-me",
      }
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers["content-encoding"]).toBeUndefined();
    expect(init.headers["x-custom"]).toBe("keep-me");
    expect(init.headers["Content-Type"]).toBe("application/json");
  });

  it("coerces stringified integer constraints (e.g. maxItems: '12') in Antigravity tool schemas", () => {
    const out = antigravityToOpenAIRequest(
      "cx/gpt-6.2-sol-medium",
      {
        request: {
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
          tools: [
            {
              functionDeclarations: [
                {
                  name: "update_steps",
                  description: "Update steps",
                  parameters: {
                    type: "OBJECT",
                    properties: {
                      steps: {
                        type: "ARRAY",
                        maxItems: "12",
                        minItems: "1",
                        items: {
                          type: "OBJECT",
                          properties: {
                            title: { type: "STRING", maxLength: "80" },
                          },
                        },
                      },
                    },
                  },
                },
              ],
            },
          ],
        },
      },
      true
    );

    const stepsSchema = out.tools[0].function.parameters.properties.steps;
    expect(stepsSchema.type).toBe("array");
    expect(stepsSchema.maxItems).toBe(12);
    expect(stepsSchema.minItems).toBe(1);
    expect(stepsSchema.items.properties.title.maxLength).toBe(80);
  });
});
