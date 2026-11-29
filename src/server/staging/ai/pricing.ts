import { and, eq, isNotNull, lte, sql } from "drizzle-orm";
import type { TestCost, TestEstimate } from "@/lib/contracts";
import { LLM_EFFORTS, TEST_TOOLS, type LlmEffort, type LlmUsage, type ResponderContext } from "@/lib/domain";
import { CACHE_WRITE_PRICE_MULTIPLIER, modelSpec, TEST_MODEL_CATALOG, type ModelPrice, type ModelSpec } from "../../config";
import type { AppContext } from "../../context";
import { testCaseResults, testCaseRuns, testExtractionAttempts } from "../../db/schema";
import { buildExtractionUserMessage, EXTRACTION_MAX_TOKENS, EXTRACTION_SYSTEM_PROMPT } from "../../extraction/prompt";
import type { TranscriptEntry } from "../../interview/transcript";

/**
 * What model calls cost, at the catalog's list prices (config.ts), and what a run of extractions
 * will. Costs are worked out on read from the stored token counts; only a run's estimate is stored.
 * Every figure is an estimate: the provider's bill is the source of truth.
 */

/**
 * One call's cost. Null without a catalog price or without token counts. Approximate when the
 * server-side fallback served part of it: it is priced at the requested model.
 */
export function costOfUsage(model: string, usage: LlmUsage | null, options: { fallbackUsed: boolean }): TestCost {
  const spec = modelSpec(model);
  if (!spec || !usage) return { usd: null, approximate: false };
  const card = priceCard(spec, usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens);
  const usd =
    (usage.inputTokens * card.inputPerMTok +
      usage.cacheWriteTokens * card.inputPerMTok * CACHE_WRITE_PRICE_MULTIPLIER +
      usage.cacheReadTokens * card.cacheReadPerMTok +
      usage.outputTokens * card.outputPerMTok) /
    1e6;
  return { usd, approximate: options.fallbackUsed };
}

/**
 * Costs added up. Nothing to add is $0; parts with no known cost make the total approximate, and a
 * total of only unknown parts is unknown.
 */
export function sumCosts(costs: readonly TestCost[]): TestCost {
  if (costs.length === 0) return { usd: 0, approximate: false };
  const known = costs.filter((cost) => cost.usd !== null);
  const approximate = costs.some((cost) => cost.approximate) || known.length < costs.length;
  if (known.length === 0) return { usd: null, approximate };
  return { usd: known.reduce((sum, cost) => sum + (cost.usd ?? 0), 0), approximate };
}

/** The card a prompt of this many tokens (input + cache read + cache write) is billed on. */
function priceCard(spec: ModelSpec, promptTokens: number): ModelPrice {
  return spec.longPromptPrice && promptTokens > spec.longPromptPrice.aboveInputTokens ? spec.longPromptPrice : spec.price;
}

// ---------------------------------------------------------------------------
// Estimates
// ---------------------------------------------------------------------------

/** One chat (or test case) to extract: its user message's length is all an estimate needs. */
export interface EstimateSubject {
  context: ResponderContext;
  userMessageChars: number;
}

/**
 * A chat as an estimate subject: the length of the user message its extraction sends (a test case
 * stores it at save, so estimates over many cases decrypt nothing).
 */
export function estimateSubjectOf(chat: { context: ResponderContext; entries: readonly TranscriptEntry[] }): EstimateSubject {
  return { context: chat.context, userMessageChars: buildExtractionUserMessage({ context: chat.context, entries: chat.entries }).length };
}

/**
 * The cost and time of extracting `subjects` with this model and effort.
 * - Prompt tokens: the system prompt and user message length times tokens per character, learned from
 *   this model's recent usable replies (at least minSamples), else 1 / defaultCharsPerToken. Priced as
 *   cache writes: top-level automatic caching puts the breakpoint after each chat's own transcript,
 *   so each call writes the cache and none reads it.
 * - Output tokens: the median of this model's recent usable replies at this effort ("measured"), or
 *   the effort's typical length ("typical").
 * - about: one attempt each. At most: every subject retried, each attempt using all its room.
 * - minutes: one background job per batch of cases, each a minute to five.
 */
export async function estimateExtraction(
  ctx: Pick<AppContext, "db">,
  input: { model: string; effort: LlmEffort; subjects: readonly EstimateSubject[] },
): Promise<TestEstimate> {
  return estimateFrom(await loadReplyHistory(ctx), input);
}

/** Every catalog model at every effort, for the pages that show a picker (one read of the history). */
export async function estimatesForEveryModel(ctx: Pick<AppContext, "db">, subjects: readonly EstimateSubject[]): Promise<TestEstimate[]> {
  const history = await loadReplyHistory(ctx);
  return TEST_MODEL_CATALOG.flatMap((spec) => LLM_EFFORTS.map((effort) => estimateFrom(history, { model: spec.id, effort, subjects })));
}

/** One usable reply's numbers, from a re-run or the app's own extraction, or from a test-case run. */
interface ReplySample {
  model: string;
  effort: string;
  promptChars: number;
  promptTokens: number;
  outputTokens: number;
  /** When it was recorded, in ms (0 when unknown). */
  at: number;
}

function estimateFrom(history: readonly ReplySample[], input: { model: string; effort: LlmEffort; subjects: readonly EstimateSubject[] }): TestEstimate {
  const { model, effort, subjects } = input;
  const { minSamples, sampleSize, defaultCharsPerToken, outputTokensByEffort } = TEST_TOOLS.estimate;
  const ofModel = history.filter((sample) => sample.model === model);
  const atEffort = ofModel.filter((sample) => sample.effort === effort).slice(0, sampleSize);
  const measured = atEffort.length >= minSamples;
  const outputTokens = measured ? median(atEffort.map((sample) => sample.outputTokens)) : outputTokensByEffort[effort];
  const batches = Math.ceil(subjects.length / TEST_TOOLS.caseBatchSize);
  const base = {
    model,
    effort,
    cases: subjects.length,
    basis: measured ? ("measured" as const) : ("typical" as const),
    samples: atEffort.length,
    minutes: { low: batches, high: 5 * batches },
  };
  const spec = modelSpec(model);
  if (!spec) return { ...base, aboutUsd: null, atMostUsd: null };

  const rate = learnedTokenRate(ofModel.slice(0, sampleSize)) ?? { tokens: 1, chars: defaultCharsPerToken };
  let aboutUsd = 0;
  let atMostUsd = 0;
  for (const subject of subjects) {
    // Whole numbers divided once, so a prompt that is an exact number of tokens isn't rounded up a token.
    const promptTokens = Math.ceil(((EXTRACTION_SYSTEM_PROMPT.length + subject.userMessageChars) * rate.tokens) / rate.chars);
    const card = priceCard(spec, promptTokens);
    const promptUsd = (promptTokens * card.inputPerMTok * CACHE_WRITE_PRICE_MULTIPLIER) / 1e6;
    aboutUsd += promptUsd + (outputTokens * card.outputPerMTok) / 1e6;
    atMostUsd += 2 * (promptUsd + (EXTRACTION_MAX_TOKENS * card.outputPerMTok) / 1e6);
  }
  return { ...base, aboutUsd, atMostUsd };
}

/** Prompt tokens per character over these replies, as tokens over characters, or null with fewer than minSamples of them. */
function learnedTokenRate(samples: readonly ReplySample[]): { tokens: number; chars: number } | null {
  const usable = samples.filter((sample) => sample.promptChars > 0);
  if (usable.length < TEST_TOOLS.estimate.minSamples) return null;
  return {
    tokens: usable.reduce((sum, sample) => sum + sample.promptTokens, 0),
    chars: usable.reduce((sum, sample) => sum + sample.promptChars, 0),
  };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * The most recent usable replies for each model and effort (sampleSize of each), newest first: from
 * test_extraction_attempts (the app's own extraction and re-runs) and from test-case runs. Their
 * clocks differ (test time, real time), which only shifts which recent replies count.
 */
async function loadReplyHistory(ctx: Pick<AppContext, "db">): Promise<ReplySample[]> {
  const n = TEST_TOOLS.estimate.sampleSize;
  const a = testExtractionAttempts;
  const rankedAttempts = ctx.db
    .select({
      model: a.model,
      effort: a.effort,
      promptChars: a.promptChars,
      inputTokens: a.inputTokens,
      outputTokens: a.outputTokens,
      cacheReadTokens: a.cacheReadTokens,
      cacheWriteTokens: a.cacheWriteTokens,
      at: a.createdAt,
      rank: sql<number>`row_number() over (partition by ${a.model}, ${a.effort} order by ${a.createdAt} desc, ${a.id} desc)`.as("rank"),
    })
    .from(a)
    .where(and(eq(a.outcome, "usable"), isNotNull(a.inputTokens), isNotNull(a.outputTokens)))
    .as("ranked_attempts");
  const attempts = await ctx.db.select().from(rankedAttempts).where(lte(rankedAttempts.rank, n));

  const r = testCaseResults;
  const runs = testCaseRuns;
  const rankedResults = ctx.db
    .select({
      attempts: r.attempts,
      at: r.finishedAt,
      rank: sql<number>`row_number() over (partition by ${runs.model}, ${runs.effort} order by ${r.finishedAt} desc nulls last, ${r.id} desc)`.as("rank"),
    })
    .from(r)
    .innerJoin(runs, eq(r.runId, runs.id))
    .where(eq(r.status, "done"))
    .as("ranked_results");
  const results = await ctx.db.select().from(rankedResults).where(lte(rankedResults.rank, n));

  const samples: ReplySample[] = attempts.map((row) => ({
    model: row.model,
    effort: row.effort,
    promptChars: row.promptChars,
    promptTokens: (row.inputTokens ?? 0) + (row.cacheReadTokens ?? 0) + (row.cacheWriteTokens ?? 0),
    outputTokens: row.outputTokens ?? 0,
    at: row.at.getTime(),
  }));
  for (const result of results) {
    for (const attempt of Array.isArray(result.attempts) ? result.attempts : []) {
      if (attempt.outcome !== "usable" || !attempt.usage) continue;
      samples.push({
        model: attempt.model,
        effort: attempt.effort,
        promptChars: attempt.promptChars,
        promptTokens: attempt.usage.inputTokens + attempt.usage.cacheReadTokens + attempt.usage.cacheWriteTokens,
        outputTokens: attempt.usage.outputTokens,
        at: result.at?.getTime() ?? 0,
      });
    }
  }
  return samples.sort((x, y) => y.at - x.at);
}
