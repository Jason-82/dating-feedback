import { describe, expect, it } from "vitest";
import { createAnthropicLlm } from "@/server/llm/anthropic";
import { LLM_PURPOSES, type LlmJsonRequest, type LlmPurpose } from "@/server/llm/types";

/**
 * The Anthropic client (llm/anthropic.ts) over a fake fetch, so nothing reaches the network. Every
 * call a caller makes must be exactly one request: the hourly ceiling counts one unit per call, and
 * no call may outlast its timeout. The SDK on its own retries errors and timeouts, after a wait.
 */

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function request(purpose: LlmPurpose, timeoutMs = 5_000): LlmJsonRequest {
  return { purpose, model: "m", system: "s", messages: [{ role: "user", content: "u" }], jsonSchema: {}, maxTokens: 10, effort: "low", timeoutMs };
}

/** A client whose requests `answer` handles; `requests()` says how many it made. */
function clientAnswering(answer: Fetch) {
  let count = 0;
  const fetch: Fetch = (input, init) => {
    count += 1;
    return answer(input, init);
  };
  return { llm: createAnthropicLlm({ apiKey: "sk-test-never-sent", fetch }), requests: () => count };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

const overloaded = () => jsonResponse(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
const rateLimited = () => jsonResponse(429, { type: "error", error: { type: "rate_limit_error", message: "Slow down" } }, { "retry-after": "20" });

/** Never answers; fails as the SDK's own timeout aborts it. */
const hangs: Fetch = (_input, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), { once: true });
  });

describe("the Anthropic client", () => {
  it("returns the reply's text and the model that served it", async () => {
    const message = {
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "served-model",
      content: [{ type: "text", text: '{"ok":true}' }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    const { llm, requests } = clientAnswering(async () => jsonResponse(200, message));
    expect(await llm.completeJson(request("extraction"))).toMatchObject({ ok: true, text: '{"ok":true}', model: "served-model" });
    expect(requests()).toBe(1);
  });

  for (const purpose of LLM_PURPOSES) {
    describe(`for ${purpose}`, () => {
      it("makes one request when the API is overloaded, which the SDK would retry, and reports a provider error", async () => {
        const { llm, requests } = clientAnswering(async () => overloaded());
        expect(await llm.completeJson(request(purpose))).toMatchObject({ ok: false, reason: "provider_error" });
        expect(requests()).toBe(1);
      });

      it("doesn't wait out a rate limit's Retry-After: one request, answered at once", async () => {
        const { llm, requests } = clientAnswering(async () => rateLimited());
        const started = performance.now();
        expect(await llm.completeJson(request(purpose))).toMatchObject({ ok: false, reason: "provider_error" });
        expect(performance.now() - started).toBeLessThan(5_000);
        expect(requests()).toBe(1);
      });

      it("ends a call at its timeout, as one request, and reports the timeout", async () => {
        const { llm, requests } = clientAnswering(hangs);
        expect(await llm.completeJson(request(purpose, 50))).toEqual({
          ok: false,
          reason: "timeout",
          latencyMs: expect.any(Number),
          detail: "APIConnectionTimeoutError",
        });
        expect(requests()).toBe(1);
      });
    });
  }
});
