import type { TestModelOption } from "@/lib/contracts";
import { LLM_EFFORTS, type LlmEffort } from "@/lib/domain";
import { modelSpec, TEST_MODEL_CATALOG, type AppConfig, type ModelSpec } from "../../config";
import { AppError } from "../../errors";

/**
 * The models the AI testing tools offer, read from the catalog in config.ts (the only home of model
 * ids and prices). Re-runs and test-case runs take catalog models only; a model check also takes a
 * configured model the catalog doesn't list, since that is what the app's own chats are calling.
 */

const PICK_A_MODEL = "Pick one of the listed models.";

/**
 * The catalog in its order, each marked with what the app is configured to use it for, then any
 * configured model the catalog doesn't list (no price, so its costs show as unknown).
 */
export function testModelOptions(config: Pick<AppConfig, "llm">): TestModelOption[] {
  const { interviewModel, extractionModel } = config.llm;
  const usedFor = (id: string) => ({ interview: id === interviewModel, extraction: id === extractionModel });
  const options: TestModelOption[] = TEST_MODEL_CATALOG.map((spec) => ({
    id: spec.id,
    label: spec.label,
    efforts: [...LLM_EFFORTS],
    serverSideFallback: spec.serverSideFallback,
    needsDataRetention: spec.needsDataRetention,
    price: { inputPerMTok: spec.price.inputPerMTok, outputPerMTok: spec.price.outputPerMTok, cacheReadPerMTok: spec.price.cacheReadPerMTok },
    usedFor: usedFor(spec.id),
  }));
  for (const id of new Set([interviewModel, extractionModel])) {
    if (modelSpec(id)) continue;
    options.push({
      id,
      label: id,
      efforts: [...LLM_EFFORTS],
      serverSideFallback: serverSideFallbackFor(id),
      needsDataRetention: false,
      price: null,
      usedFor: usedFor(id),
    });
  }
  return options;
}

/** The catalog entry for a model a request named, or bad_request. */
export function requireCatalogModel(id: unknown): ModelSpec {
  const spec = typeof id === "string" ? modelSpec(id) : undefined;
  if (!spec) throw new AppError("bad_request", PICK_A_MODEL);
  return spec;
}

export function requireCatalogEffort(effort: unknown): LlmEffort {
  if (typeof effort !== "string" || !(LLM_EFFORTS as readonly string[]).includes(effort)) {
    throw new AppError("bad_request", "Pick one of the listed efforts.");
  }
  return effort as LlmEffort;
}

/** A model "Check the model now" may call: one the app is configured with, or a catalog model. */
export function checkableModel(config: Pick<AppConfig, "llm">, id: unknown): string {
  if (typeof id === "string" && (id === config.llm.interviewModel || id === config.llm.extractionModel || modelSpec(id))) return id;
  throw new AppError("bad_request", PICK_A_MODEL);
}

/** The catalog's label, or the id itself for a model it doesn't list. */
export function modelLabel(id: string): string {
  return modelSpec(id)?.label ?? id;
}

/**
 * Whether a test-tool request to this model takes the server-side refusal fallback. A model the
 * catalog doesn't list gets it, as every production request does.
 */
export function serverSideFallbackFor(id: string): boolean {
  return modelSpec(id)?.serverSideFallback ?? true;
}
