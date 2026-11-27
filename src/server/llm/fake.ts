import type { LlmClient, LlmJsonRequest, LlmJsonResult, LlmPurpose } from "./types";

/**
 * A deterministic LLM for tests and for running the app locally without an API key.
 *
 * Each purpose has a handler that receives the request and returns either the JSON text the model
 * would have produced, or an error result. Tests pass their own handlers (for example to return
 * invalid JSON and exercise the retry path). Default handlers for local development are registered
 * by the modules that own each purpose (see `registerDefaultFakeHandler`).
 */
export type FakeHandler = (request: LlmJsonRequest, callIndex: number) => string | LlmJsonResult | Promise<string | LlmJsonResult>;

const defaultHandlers = new Map<LlmPurpose, FakeHandler>();

/** Owning modules (interview, extraction) register a sensible default so `npm run dev` works without a key. */
export function registerDefaultFakeHandler(purpose: LlmPurpose, handler: FakeHandler): void {
  defaultHandlers.set(purpose, handler);
}

export interface FakeLlm extends LlmClient {
  /** Every request made, in order (tests can inspect prompts). */
  calls: LlmJsonRequest[];
  setHandler(purpose: LlmPurpose, handler: FakeHandler | undefined): void;
}

export function createFakeLlm(handlers: Partial<Record<LlmPurpose, FakeHandler>> = {}): FakeLlm {
  const own = new Map<LlmPurpose, FakeHandler>(Object.entries(handlers) as [LlmPurpose, FakeHandler][]);
  const calls: LlmJsonRequest[] = [];
  const counts = new Map<LlmPurpose, number>();

  return {
    calls,
    setHandler(purpose, handler) {
      if (handler) own.set(purpose, handler);
      else own.delete(purpose);
    },
    async completeJson(request) {
      calls.push(request);
      const index = counts.get(request.purpose) ?? 0;
      counts.set(request.purpose, index + 1);
      const handler = own.get(request.purpose) ?? defaultHandlers.get(request.purpose);
      if (!handler) {
        return { ok: false, reason: "provider_error", latencyMs: 0, detail: `no fake handler for ${request.purpose}` };
      }
      const out = await handler(request, index);
      if (typeof out === "string") return { ok: true, text: out, model: `fake:${request.model}`, latencyMs: 0 };
      return out;
    },
  };
}
