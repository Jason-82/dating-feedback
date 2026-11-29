import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestCaseResultAttempt } from "@/lib/contracts";
import { LLM_EFFORTS, TEST_TOOLS, type LlmEffort, type LlmUsage } from "@/lib/domain";
import { CACHE_WRITE_PRICE_MULTIPLIER, TEST_MODEL_CATALOG, type ModelPrice } from "@/server/config";
import { testCaseResults, testCaseRuns, testCases, testExtractionAttempts } from "@/server/db/schema";
import { buildExtractionUserMessage, EXTRACTION_MAX_TOKENS, EXTRACTION_SYSTEM_PROMPT } from "@/server/extraction/prompt";
import { costOfUsage, estimateExtraction, estimatesForEveryModel, estimateSubjectOf, sumCosts } from "@/server/staging/ai/pricing";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeAnsweredLink, makeUser } from "../helpers/fixtures";

/**
 * Costs and estimates (src/server/staging/ai/pricing.ts, final design section 7). Prices are read
 * from the catalog, never written here (guardrail G9).
 */

const usage = (u: Partial<LlmUsage> = {}): LlmUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, ...u });
const longCard = TEST_MODEL_CATALOG.find((spec) => spec.longPromptPrice);
const [opus, sonnet] = TEST_MODEL_CATALOG as [(typeof TEST_MODEL_CATALOG)[number], (typeof TEST_MODEL_CATALOG)[number]];

function priced(card: ModelPrice, u: LlmUsage): number {
  return (
    (u.inputTokens * card.inputPerMTok +
      u.cacheWriteTokens * card.inputPerMTok * CACHE_WRITE_PRICE_MULTIPLIER +
      u.cacheReadTokens * card.cacheReadPerMTok +
      u.outputTokens * card.outputPerMTok) /
    1e6
  );
}

describe("what a call cost", () => {
  it("prices each catalog model from its own card", () => {
    const u = usage({ inputTokens: 1_200, outputTokens: 800, cacheReadTokens: 3_000, cacheWriteTokens: 2_500 });
    for (const spec of TEST_MODEL_CATALOG) {
      const cost = costOfUsage(spec.id, u, { fallbackUsed: false });
      expect(cost.usd, spec.id).toBeCloseTo(priced(spec.price, u), 12);
      expect(cost.approximate).toBe(false);
    }
  });

  it("charges cache writes at the multiplier times the input price", () => {
    const cost = costOfUsage(opus.id, usage({ cacheWriteTokens: 1_000_000 }), { fallbackUsed: false });
    expect(cost.usd).toBeCloseTo(opus.price.inputPerMTok * CACHE_WRITE_PRICE_MULTIPLIER, 12);
  });

  it("uses the long-prompt card once the prompt is over its limit, counting cache reads and writes", () => {
    expect(longCard?.longPromptPrice).toBeDefined();
    const above = longCard!.longPromptPrice!.aboveInputTokens;
    const atLimit = usage({ inputTokens: above - 1_000, cacheReadTokens: 1_000, outputTokens: 500 });
    const overLimit = usage({ inputTokens: above - 1_000, cacheReadTokens: 600, cacheWriteTokens: 401, outputTokens: 500 });
    expect(costOfUsage(longCard!.id, atLimit, { fallbackUsed: false }).usd).toBeCloseTo(priced(longCard!.price, atLimit), 12);
    expect(costOfUsage(longCard!.id, overLimit, { fallbackUsed: false }).usd).toBeCloseTo(priced(longCard!.longPromptPrice!, overLimit), 12);
  });

  it("is unknown for a model off the catalog or a call without token counts", () => {
    expect(costOfUsage("not-a-catalog-model", usage({ inputTokens: 10 }), { fallbackUsed: false })).toEqual({ usd: null, approximate: false });
    expect(costOfUsage(opus.id, null, { fallbackUsed: true })).toEqual({ usd: null, approximate: false });
  });

  it("is approximate when the fallback served part of it, priced at the requested model", () => {
    const u = usage({ inputTokens: 100, outputTokens: 100 });
    expect(costOfUsage(opus.id, u, { fallbackUsed: true })).toEqual({ usd: priced(opus.price, u), approximate: true });
  });

  it("adds costs up: unknown parts make the total approximate, and nothing at all is $0", () => {
    expect(sumCosts([])).toEqual({ usd: 0, approximate: false });
    expect(sumCosts([{ usd: 0.5, approximate: false }, { usd: 0.25, approximate: false }])).toEqual({ usd: 0.75, approximate: false });
    expect(sumCosts([{ usd: 0.5, approximate: false }, { usd: null, approximate: false }])).toEqual({ usd: 0.5, approximate: true });
    expect(sumCosts([{ usd: 0.5, approximate: true }])).toEqual({ usd: 0.5, approximate: true });
    expect(sumCosts([{ usd: null, approximate: false }])).toEqual({ usd: null, approximate: true });
  });
});

describe("estimates", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset();
  });
  afterAll(async () => {
    await t.close();
  });

  const subjects = [
    { context: "single_date" as const, userMessageChars: 2_400 },
    { context: "ended_after_dates" as const, userMessageChars: 900 },
  ];

  /** One prompt's cost written to the cache, and one reply's, for this many prompt tokens. */
  function oneAttempt(card: ModelPrice, promptTokens: number, outputTokens: number) {
    const prompt = (promptTokens * card.inputPerMTok * CACHE_WRITE_PRICE_MULTIPLIER) / 1e6;
    return { about: prompt + (outputTokens * card.outputPerMTok) / 1e6, atMost: 2 * (prompt + (EXTRACTION_MAX_TOKENS * card.outputPerMTok) / 1e6) };
  }

  async function interviewId(): Promise<string> {
    const user = await makeUser(t.ctx);
    const { response } = await makeAnsweredLink(t.ctx, user.id, { items: [{ code: "positive.fun", polarity: "positive", source: "interview" }] });
    return response.interviewId!;
  }

  async function usableAttempt(
    interview: string,
    spec: { model: string; effort: LlmEffort; promptChars: number; inputTokens: number; outputTokens: number; at: Date; outcome?: "usable" | "not_json" },
  ) {
    await t.ctx.db.insert(testExtractionAttempts).values({
      id: randomUUID(),
      interviewId: interview,
      runId: randomUUID(),
      attempt: 1,
      model: spec.model,
      effort: spec.effort,
      extractionVersion: "extraction-test",
      promptFingerprint: "abc123",
      promptChars: spec.promptChars,
      outcome: spec.outcome ?? "usable",
      latencyMs: 1_000,
      inputTokens: spec.inputTokens,
      outputTokens: spec.outputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      createdAt: spec.at,
    });
  }

  it("goes on a typical reply length and the default characters per token without history", async () => {
    const estimate = await estimateExtraction(t.ctx, { model: opus.id, effort: "medium", subjects });
    const output = TEST_TOOLS.estimate.outputTokensByEffort.medium;
    const each = subjects.map((s) =>
      oneAttempt(opus.price, Math.ceil((EXTRACTION_SYSTEM_PROMPT.length + s.userMessageChars) / TEST_TOOLS.estimate.defaultCharsPerToken), output),
    );
    expect(estimate).toMatchObject({ model: opus.id, effort: "medium", cases: 2, basis: "typical", samples: 0, minutes: { low: 1, high: 5 } });
    expect(estimate.aboutUsd).toBeCloseTo(each.reduce((sum, e) => sum + e.about, 0), 12);
    expect(estimate.atMostUsd).toBeCloseTo(each.reduce((sum, e) => sum + e.atMost, 0), 12);
  });

  it("measures from this model's recent usable replies once there are enough, at this effort only for the output", async () => {
    const interview = await interviewId();
    const at = (minutes: number) => new Date(t.clock.now().getTime() - minutes * 60_000);
    // Three usable replies at medium (outputs 900, 300 and 600: median 600), each 2 characters a token.
    for (const [i, output] of [900, 300, 600].entries()) {
      await usableAttempt(interview, { model: sonnet.id, effort: "medium", promptChars: 20_000, inputTokens: 10_000, outputTokens: output, at: at(i + 1) });
    }
    // Neither counts: another model, and a reply that wasn't usable.
    await usableAttempt(interview, { model: opus.id, effort: "medium", promptChars: 100, inputTokens: 100_000, outputTokens: 99_000, at: at(1) });
    await usableAttempt(interview, { model: sonnet.id, effort: "medium", promptChars: 100, inputTokens: 100_000, outputTokens: 99_000, at: at(1), outcome: "not_json" });

    const medium = await estimateExtraction(t.ctx, { model: sonnet.id, effort: "medium", subjects });
    const each = subjects.map((s) => oneAttempt(sonnet.price, Math.ceil((EXTRACTION_SYSTEM_PROMPT.length + s.userMessageChars) / 2), 600));
    expect(medium).toMatchObject({ basis: "measured", samples: 3 });
    expect(medium.aboutUsd).toBeCloseTo(each.reduce((sum, e) => sum + e.about, 0), 12);
    expect(medium.atMostUsd).toBeCloseTo(each.reduce((sum, e) => sum + e.atMost, 0), 12);

    // At another effort the output length is typical, but the prompt still uses the learned rate.
    const high = await estimateExtraction(t.ctx, { model: sonnet.id, effort: "high", subjects: [subjects[0]!] });
    const typical = oneAttempt(sonnet.price, Math.ceil((EXTRACTION_SYSTEM_PROMPT.length + subjects[0]!.userMessageChars) / 2), TEST_TOOLS.estimate.outputTokensByEffort.high);
    expect(high).toMatchObject({ basis: "typical", samples: 0 });
    expect(high.aboutUsd).toBeCloseTo(typical.about, 12);

    // One reply at high isn't enough to go by, but the estimate says there is one.
    await usableAttempt(interview, { model: sonnet.id, effort: "high", promptChars: 20_000, inputTokens: 10_000, outputTokens: 50, at: at(1) });
    const fewer = await estimateExtraction(t.ctx, { model: sonnet.id, effort: "high", subjects: [subjects[0]!] });
    expect(fewer).toMatchObject({ basis: "typical", samples: 1 });
    expect(fewer.aboutUsd).toBeCloseTo(typical.about, 12);
  });

  it("counts test-case runs' usable attempts too", async () => {
    const caseId = randomUUID();
    const now = t.clock.now();
    await t.ctx.db.insert(testCases).values({
      id: caseId,
      titleEnc: "x",
      context: "single_date",
      transcriptEnc: "x",
      responderEnc: "x",
      userMessageChars: 100,
      expected: { safetyFlag: false, items: [] },
      createdAt: now,
      updatedAt: now,
    });
    const attempt = (outputTokens: number): TestCaseResultAttempt => ({
      attempt: 1,
      model: opus.id,
      servedModel: opus.id,
      effort: "low",
      outcome: "usable",
      configProblem: null,
      httpStatus: null,
      issues: [],
      latencyMs: 900,
      promptChars: 3_000,
      usage: usage({ inputTokens: 1_000, outputTokens }),
      fallbackUsed: false,
    });
    for (const output of [100, 200, 400]) {
      const runId = randomUUID();
      await t.ctx.db.insert(testCaseRuns).values({
        id: runId,
        model: opus.id,
        effort: "low",
        extractionVersion: "extraction-test",
        promptFingerprint: "abc123",
        scope: "one",
        status: "done",
        caseCount: 1,
        batchCount: 1,
        estimate: { aboutUsd: 0, atMostUsd: 0, basis: "typical" },
        createdAt: now,
      });
      await t.ctx.db.insert(testCaseResults).values({
        id: randomUUID(),
        runId,
        caseId,
        batch: 0,
        position: 0,
        status: "done",
        attempts: [{ ...attempt(output), outcome: "not_json", usage: usage({ inputTokens: 1_000, outputTokens: 7_000 }) }, { ...attempt(output), attempt: 2 }],
        finishedAt: now,
      });
    }
    const estimate = await estimateExtraction(t.ctx, { model: opus.id, effort: "low", subjects: [subjects[1]!] });
    const expected = oneAttempt(opus.price, Math.ceil((EXTRACTION_SYSTEM_PROMPT.length + subjects[1]!.userMessageChars) / 3), 200);
    expect(estimate).toMatchObject({ basis: "measured", samples: 3 });
    expect(estimate.aboutUsd).toBeCloseTo(expected.about, 12);
  });

  it("has no amounts for a model off the catalog, and takes a minute to five per batch of cases", async () => {
    const many = Array.from({ length: TEST_TOOLS.caseBatchSize * 2 + 1 }, () => subjects[0]!);
    const estimate = await estimateExtraction(t.ctx, { model: "not-a-catalog-model", effort: "low", subjects: many });
    expect(estimate).toMatchObject({ aboutUsd: null, atMostUsd: null, cases: many.length, minutes: { low: 3, high: 15 } });
    expect(await estimateExtraction(t.ctx, { model: opus.id, effort: "low", subjects: [] })).toMatchObject({ cases: 0, aboutUsd: 0, atMostUsd: 0, minutes: { low: 0, high: 0 } });
  });

  it("measures a chat by the user message its extraction sends", () => {
    const entries = [
      { role: "interviewer" as const, kind: "question" as const, text: "What stood out?", at: "2026-11-20T10:00:00.000Z" },
      { role: "responder" as const, kind: "answer" as const, text: "The <walk> by the river", at: "2026-11-20T10:01:00.000Z" },
    ];
    expect(estimateSubjectOf({ context: "ended_after_dates", entries })).toEqual({
      context: "ended_after_dates",
      userMessageChars: buildExtractionUserMessage({ context: "ended_after_dates", entries }).length,
    });
  });

  it("estimates every catalog model at every effort from one read", async () => {
    const all = await estimatesForEveryModel(t.ctx, subjects);
    expect(all.map((e) => `${e.model}:${e.effort}`)).toEqual(TEST_MODEL_CATALOG.flatMap((spec) => LLM_EFFORTS.map((effort) => `${spec.id}:${effort}`)));
    expect(all.every((e) => e.aboutUsd !== null && e.atMostUsd !== null && e.atMostUsd > e.aboutUsd)).toBe(true);
  });
});
