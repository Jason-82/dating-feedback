/**
 * The narrow interface every LLM call goes through. Only the interview service and the
 * extraction worker call it (spec: Architecture). Reports never touch the LLM.
 *
 * Implementations:
 * - `anthropic.ts`: Claude through the official Anthropic SDK, with structured JSON output.
 * - `fake.ts`: deterministic, scripted responses for tests and for running locally without an API key.
 * - `ceiling.ts`: wraps either one (ctx.llm always has it) to cap model calls app-wide per hour.
 *
 * Callers own validation: an `ok` result only means the provider returned text. Parse it and
 * validate it against the schema yourself, then retry or fall back as the spec says.
 */
export const LLM_PURPOSES = ["interview_turn", "extraction"] as const;
export type LlmPurpose = (typeof LLM_PURPOSES)[number];

export interface LlmJsonRequest {
  purpose: LlmPurpose;
  model: string;
  system: string;
  /** Conversation for this call. Must start with a user message. */
  messages: { role: "user" | "assistant"; content: string }[];
  /** JSON Schema the reply must follow (sent as structured-output format where supported). */
  jsonSchema: Record<string, unknown>;
  maxTokens: number;
  effort: "low" | "medium" | "high";
  timeoutMs: number;
}

export type LlmJsonResult =
  | { ok: true; text: string; model: string; latencyMs: number }
  | {
      ok: false;
      /** over_budget: the hourly ceiling on model calls was reached, so the provider wasn't called (ceiling.ts). */
      reason: "refusal" | "timeout" | "max_tokens" | "provider_error" | "empty" | "over_budget";
      latencyMs: number;
      /** Non-sensitive detail for logs (an error class or stop reason). Never includes prompt or output text. */
      detail?: string;
    };

export interface LlmClient {
  completeJson(request: LlmJsonRequest): Promise<LlmJsonResult>;
}
