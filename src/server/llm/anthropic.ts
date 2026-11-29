import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";
import type { LlmClient, LlmJsonRequest, LlmJsonResult } from "./types";

/**
 * Claude through the official Anthropic SDK.
 *
 * - Structured output: `output_config.format` with the caller's JSON Schema, so replies are JSON.
 *   Callers still validate (spec: "Validate every model reply against the JSON schema").
 * - Effort, not temperature: current Claude models reject sampling parameters, so the spec's
 *   "low temperature" is expressed as low effort plus a strict schema.
 * - Server-side refusal fallback (`fallbacks: "default"`): if the model declines on policy grounds,
 *   the API retries on Anthropic's recommended fallback model in the same call. A final
 *   `stop_reason: "refusal"` means the whole chain declined; the caller then uses its fixed path.
 * - Prompt caching on the system prompt: interview turns repeat the same system prompt.
 * - No SDK retries, for any purpose, so each attempt a caller makes is exactly one call: one unit of
 *   the hourly ceiling (ceiling.ts), billed once, and over within its timeout. The SDK's own retry,
 *   and the wait it takes first (backoff, or as long as the API's Retry-After asks), would be a call
 *   the ceiling never counted and could overrun the route's or the cron tick's time limit. Callers
 *   retry themselves: the interview service once per turn, extraction once, then its job with backoff.
 *
 * Never log prompts or outputs: they contain responder content.
 */
export function createAnthropicLlm(options: { apiKey?: string; fetch?: ClientOptions["fetch"] } = {}): LlmClient {
  const client = new Anthropic({
    // Falls back to the SDK's own credential resolution (ANTHROPIC_API_KEY etc.) when not given.
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    // Tests answer the SDK's requests themselves, so they never reach the network.
    ...(options.fetch ? { fetch: options.fetch } : {}),
    maxRetries: 0,
  });

  return {
    async completeJson(request: LlmJsonRequest): Promise<LlmJsonResult> {
      const started = Date.now();
      try {
        const response = await client.beta.messages.create(
          {
            model: request.model,
            max_tokens: request.maxTokens,
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
            cache_control: { type: "ephemeral" },
            system: request.system,
            messages: request.messages,
            output_config: {
              effort: request.effort,
              format: { type: "json_schema", schema: request.jsonSchema },
            },
          },
          { timeout: request.timeoutMs },
        );
        const latencyMs = Date.now() - started;

        if (response.stop_reason === "refusal") {
          return { ok: false, reason: "refusal", latencyMs, detail: response.stop_details?.category ?? "refusal" };
        }
        if (response.stop_reason === "max_tokens") {
          return { ok: false, reason: "max_tokens", latencyMs };
        }
        const text = response.content
          .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === "text")
          .map((block) => block.text)
          .join("");
        if (!text.trim()) return { ok: false, reason: "empty", latencyMs };
        return { ok: true, text, model: response.model, latencyMs };
      } catch (error) {
        const latencyMs = Date.now() - started;
        if (error instanceof Anthropic.APIConnectionTimeoutError) {
          return { ok: false, reason: "timeout", latencyMs, detail: "APIConnectionTimeoutError" };
        }
        if (error instanceof Anthropic.APIError) {
          return { ok: false, reason: "provider_error", latencyMs, detail: `${error.name}:${error.status ?? "none"}` };
        }
        return { ok: false, reason: "provider_error", latencyMs, detail: error instanceof Error ? error.name : "unknown" };
      }
    },
  };
}
