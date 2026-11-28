import Anthropic from "@anthropic-ai/sdk";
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
 * - No SDK retries for interview turns. The interview service retries once itself, and a turn must
 *   answer inside the interview route's 60-second limit (its maxDuration): the SDK's own retry, and
 *   the wait it takes first (backoff, or as long as the API's Retry-After asks), could overrun it.
 *   Each turn's call then takes at most its timeout. Extraction runs in the background and keeps them.
 *
 * Never log prompts or outputs: they contain responder content.
 */
export function createAnthropicLlm(options: { apiKey?: string; maxRetries?: number } = {}): LlmClient {
  const client = new Anthropic({
    // Falls back to the SDK's own credential resolution (ANTHROPIC_API_KEY etc.) when not given.
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    maxRetries: options.maxRetries ?? 1,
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
          { timeout: request.timeoutMs, ...(request.purpose === "interview_turn" ? { maxRetries: 0 } : {}) },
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
