import type { LlmConfigProblem, LlmEffort, LlmFailureReason, LlmPurpose, LlmUsage } from "@/lib/domain";
import type { RecordedCall } from "../test-recorder";

/**
 * The narrow interface every LLM call goes through. Only the interview service and the
 * extraction worker call it (spec: Architecture), plus, in the test environment only, its AI testing
 * tools (re-runs, test-case runs and model checks). Reports never touch the LLM.
 *
 * Implementations:
 * - `anthropic.ts`: Claude through the official Anthropic SDK, with structured JSON output.
 * - `fake.ts`: deterministic, scripted responses for tests and for running locally without an API key.
 * - `ceiling.ts`: wraps either one (ctx.llm always has it) to cap model calls app-wide per hour.
 *
 * Callers own validation: an `ok` result only means the provider returned text. Parse it and
 * validate it against the schema yourself, then retry or fall back as the spec says.
 */
export {
  LLM_CONFIG_PROBLEMS,
  LLM_EFFORTS,
  LLM_FAILURE_REASONS,
  LLM_PURPOSES,
  type LlmConfigProblem,
  type LlmEffort,
  type LlmFailureReason,
  type LlmPurpose,
  type LlmUsage,
} from "@/lib/domain";

export interface LlmJsonRequest {
  purpose: LlmPurpose;
  model: string;
  system: string;
  /** Conversation for this call. Must start with a user message. */
  messages: { role: "user" | "assistant"; content: string }[];
  /** JSON Schema the reply must follow (sent as structured-output format where supported). */
  jsonSchema: Record<string, unknown>;
  maxTokens: number;
  effort: LlmEffort;
  timeoutMs: number;
  /**
   * Whether the request takes the provider's server-side refusal fallback. Left out, it does, as every
   * production request does; only the test environment's tools set it, false for a model that has no
   * fallback (the model catalog in config.ts says which).
   */
  serverSideFallback?: boolean;
}

export type LlmJsonResult =
  | {
      ok: true;
      text: string;
      /** The model that served the reply. */
      model: string;
      latencyMs: number;
      /** Token counts the provider reported. Only the test environment keeps them. */
      usage?: LlmUsage;
      /** A fallback model served the reply (the requested one declined). */
      fallbackUsed?: boolean;
    }
  | {
      ok: false;
      /**
       * over_budget: the hourly ceiling on model calls was reached, so the provider wasn't called (ceiling.ts).
       * config_error: the provider refused the app's setup (configProblem says what), which no retry fixes.
       */
      reason: LlmFailureReason;
      latencyMs: number;
      /** Non-sensitive detail for logs (an error class or stop reason). Never includes prompt or output text. */
      detail?: string;
      configProblem?: LlmConfigProblem;
      /** The provider's HTTP status, when it answered with an error. */
      httpStatus?: number;
      /** For a reply that came back but can't be used (refusal, max_tokens, empty): the model that served it. */
      servedModel?: string;
      usage?: LlmUsage;
      fallbackUsed?: boolean;
      /** max_tokens only: the text that came back before the reply was cut off. Only the test environment keeps it. */
      partialText?: string;
    };

export interface LlmClient {
  completeJson(request: LlmJsonRequest): Promise<LlmJsonResult>;
}

/**
 * A result as the test environment's recorder keeps it (src/server/test-recorder.ts). Pure: building
 * one stores and logs nothing, and outside the test environment nothing receives it.
 */
export function recordedCallOf(result: LlmJsonResult): RecordedCall {
  if (result.ok) {
    return {
      ok: true,
      failure: null,
      configProblem: null,
      httpStatus: null,
      errorClass: null,
      latencyMs: result.latencyMs,
      servedModel: result.model,
      usage: result.usage ?? null,
      fallbackUsed: result.fallbackUsed ?? false,
      text: result.text,
    };
  }
  return {
    ok: false,
    failure: result.reason,
    configProblem: result.configProblem ?? null,
    httpStatus: result.httpStatus ?? null,
    errorClass: errorClassOf(result.detail),
    latencyMs: result.latencyMs,
    servedModel: result.servedModel ?? null,
    usage: result.usage ?? null,
    fallbackUsed: result.fallbackUsed ?? false,
    text: result.partialText ?? null,
  };
}

/** A detail reduced to [A-Za-z0-9_.:-], at most 80 characters, as the job queue keeps error codes. */
function errorClassOf(detail: string | undefined): string | null {
  if (!detail) return null;
  return detail.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 80) || null;
}
