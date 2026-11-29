import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";
import type { LlmClient, LlmConfigProblem, LlmJsonRequest, LlmJsonResult, LlmUsage } from "./types";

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
 *   Every production request takes it; only the test environment's tools turn it off, for a model
 *   that has none (request.serverSideFallback false), which then gets neither the beta nor the field.
 * - Prompt caching on the system prompt: interview turns repeat the same system prompt.
 * - No SDK retries, for any purpose, so each attempt a caller makes is exactly one call: one unit of
 *   the hourly ceiling (ceiling.ts), billed once, and over within its timeout. The SDK's own retry,
 *   and the wait it takes first (backoff, or as long as the API's Retry-After asks), would be a call
 *   the ceiling never counted and could overrun the route's or the cron tick's time limit. Callers
 *   retry themselves: the interview service once per turn, extraction once, then its job with backoff.
 * - A refused setup (decision 5: a bad key, no access, an unknown model, billing, a spend limit, an
 *   account on hold) is a config_error naming the problem, so callers stop retrying what can't work
 *   and the log says what to fix. Every other error stays a provider_error.
 * - Results carry the token counts the provider reported and the model that served the reply. Only
 *   the test environment keeps either; nothing here logs them.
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
            // Spread where the two fields always were, so a request that takes them is byte for byte as before.
            ...(request.serverSideFallback === false ? {} : serverSideFallback()),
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
        const served = servedOf(response);

        // The checks run in the order they always did, on the reply as it came: what `served` holds
        // is bookkeeping, read so that an odd reply can't make it throw and change how a call went.
        if (response.stop_reason === "refusal") {
          return { ok: false, reason: "refusal", latencyMs, detail: response.stop_details?.category ?? "refusal", ...served };
        }
        if (response.stop_reason === "max_tokens") {
          const partialText = Array.isArray(response.content) ? textOf(response.content) : "";
          return { ok: false, reason: "max_tokens", latencyMs, ...served, ...(partialText ? { partialText } : {}) };
        }
        const text = textOf(response.content);
        if (!text.trim()) return { ok: false, reason: "empty", latencyMs, ...served };
        return { ok: true, text, model: response.model, latencyMs, ...(served.usage ? { usage: served.usage } : {}), fallbackUsed: served.fallbackUsed };
      } catch (error) {
        const latencyMs = Date.now() - started;
        if (error instanceof Anthropic.APIConnectionTimeoutError) {
          return { ok: false, reason: "timeout", latencyMs, detail: "APIConnectionTimeoutError" };
        }
        if (error instanceof Anthropic.APIError) {
          const detail = `${error.name}:${error.status ?? "none"}`;
          const httpStatus = typeof error.status === "number" ? { httpStatus: error.status } : {};
          const configProblem = configProblemOf(error);
          if (configProblem) return { ok: false, reason: "config_error", configProblem, latencyMs, detail, ...httpStatus };
          return { ok: false, reason: "provider_error", latencyMs, detail, ...httpStatus };
        }
        return { ok: false, reason: "provider_error", latencyMs, detail: error instanceof Error ? error.name : "unknown" };
      }
    },
  };
}

/** The server-side refusal fallback: its beta, and the field that asks for the default fallback chain. */
function serverSideFallback(): { betas: string[]; fallbacks: "default" } {
  return { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" };
}

/**
 * The error codes (error.details.error_code) of a spend limit: the organization's own monthly limit
 * (a 429 without Retry-After), a contract's, or a linked organization's (a 402). Waiting the hour
 * out doesn't lift any of them.
 */
const SPEND_LIMIT_CODES = new Set(["enforced_spend_limit_reached", "contract_spend_limit_reached", "linked_organization_spend_limit_reached"]);

/**
 * What a refused setup is, or null for an error a later call could get past (rate limits, overload,
 * a bad request, a server error). The SDK documents branching on errorCode; its status classes cover
 * the rest. The account on hold is a 400 whose code says so (lead decision D-A).
 */
function configProblemOf(error: InstanceType<typeof Anthropic.APIError>): LlmConfigProblem | null {
  if (error.errorCode !== null && SPEND_LIMIT_CODES.has(error.errorCode)) return "spend_limit";
  if (error.errorCode === "organization_on_hold") return "account_on_hold";
  if (error instanceof Anthropic.PaymentRequiredError || error.type === "billing_error") return "billing";
  if (error instanceof Anthropic.AuthenticationError) return "authentication";
  if (error instanceof Anthropic.PermissionDeniedError) return "permission";
  // An unknown model, or one the organization can't use.
  if (error instanceof Anthropic.NotFoundError) return "model_not_found";
  return null;
}

/** The reply's text blocks, joined. Throws for content that isn't a list, as it always did. */
function textOf(content: Anthropic.Beta.BetaMessage["content"]): string {
  return content
    .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === "text")
    .map((block) => block.text)
    .join("");
}

/**
 * The model that served the reply, its token counts and whether a fallback model did the work, as far
 * as the reply says: the API always sends them, but something between it and the app might not, and
 * a reply that lacks them must still count as what it is.
 */
function servedOf(response: Anthropic.Beta.BetaMessage): { servedModel?: string; usage?: LlmUsage; fallbackUsed: boolean } {
  const usage: unknown = response.usage;
  const counts = usageOf(usage);
  return {
    ...(typeof response.model === "string" ? { servedModel: response.model } : {}),
    ...(counts ? { usage: counts } : {}),
    fallbackUsed: fallbackServed(usage),
  };
}

function usageOf(usage: unknown): LlmUsage | undefined {
  if (typeof usage !== "object" || usage === null) return undefined;
  const { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } = usage as Record<string, unknown>;
  if (typeof input_tokens !== "number" || typeof output_tokens !== "number") return undefined;
  return {
    inputTokens: input_tokens,
    outputTokens: output_tokens,
    cacheReadTokens: typeof cache_read_input_tokens === "number" ? cache_read_input_tokens : 0,
    cacheWriteTokens: typeof cache_creation_input_tokens === "number" ? cache_creation_input_tokens : 0,
  };
}

/** A fallback model served the reply: the provider counts its work as a fallback_message iteration. */
function fallbackServed(usage: unknown): boolean {
  const iterations = typeof usage === "object" && usage !== null ? (usage as { iterations?: unknown }).iterations : undefined;
  return Array.isArray(iterations) && iterations.some((entry: unknown) => typeof entry === "object" && entry !== null && (entry as { type?: unknown }).type === "fallback_message");
}
