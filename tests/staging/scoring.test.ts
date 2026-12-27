import { describe, expect, it } from "vitest";
import type { TestCost, TestExpectedTheme, TestScore } from "@/lib/contracts";
import { expectedFromGrade, extractedFromKept, scoreExtraction, summarizeScores, type Extracted, type SummarizedResult } from "@/server/staging/ai/scoring";

/**
 * Scoring an extraction against what a chat should give (src/server/staging/ai/scoring.ts, final
 * design section 6): keys, matched pairs, the safety flag first, the outcome and the numbers; a
 * run's summary; and what a grade says a test case expects.
 */

const theme = (code: string, polarity: "positive" | "negative", kind: TestExpectedTheme["kind"] = null, stage: TestExpectedTheme["stage"] = null): TestExpectedTheme => ({
  code,
  polarity,
  kind,
  stage,
});
const got = (code: string, polarity: "positive" | "negative", kind: NonNullable<TestExpectedTheme["kind"]> = "fixable", stage: NonNullable<TestExpectedTheme["stage"]> = "during") =>
  theme(code, polarity, kind, stage);
const none: Extracted = { safetyFlag: false, items: [] };

describe("matching themes", () => {
  it("matches a taxonomy code on its code and side only", () => {
    const score = scoreExtraction(
      { safetyFlag: false, items: [theme("conversation.work_talk", "negative"), theme("energy.nerves", "positive")] },
      { safetyFlag: false, items: [got("energy.nerves", "negative"), got("conversation.work_talk", "negative")] },
    );
    expect(score.detail.matched.map((pair) => pair.expected.code)).toEqual(["conversation.work_talk"]);
    expect(score.detail.missing).toEqual([theme("energy.nerves", "positive")]);
    expect(score.detail.extra).toEqual([got("energy.nerves", "negative")]);
    expect(score.detail.matched[0]?.ownLabel).toBe(false);
  });

  it("keys other.no_spark and other.external on their code, like any taxonomy code", () => {
    const score = scoreExtraction(
      { safetyFlag: false, items: [theme("other.no_spark", "negative")] },
      { safetyFlag: false, items: [got("other.external", "negative", "external")] },
    );
    expect(score).toMatchObject({ matched: 0, missing: 1, extra: 1 });
  });

  it("pairs the model's own labels by side only, in stored order, and marks them as its own words", () => {
    const score = scoreExtraction(
      { safetyFlag: false, items: [theme("other.talked_about_an_ex", "negative"), theme("other.brought_their_dog_along", "negative")] },
      {
        safetyFlag: false,
        items: [got("other.kept_mentioning_a_former_partner", "negative"), got("other.liked_the_long_walk", "positive")],
      },
    );
    expect(score.detail.matched).toEqual([
      {
        expected: theme("other.talked_about_an_ex", "negative"),
        actual: got("other.kept_mentioning_a_former_partner", "negative"),
        stageMismatch: false,
        kindMismatch: false,
        ownLabel: true,
      },
    ]);
    expect(score.detail.missing).toEqual([theme("other.brought_their_dog_along", "negative")]);
    expect(score.detail.extra).toEqual([got("other.liked_the_long_walk", "positive")]);
  });

  it("compares the stage and type only where the expected theme checks them", () => {
    const score = scoreExtraction(
      {
        safetyFlag: false,
        items: [
          theme("conversation.work_talk", "negative", "fixable", "during"),
          theme("energy.nerves", "negative", "fixable", "first_impression"),
          theme("fit.values", "negative", "fit", null),
          theme("planning.late", "negative", null, null),
        ],
      },
      {
        safetyFlag: false,
        items: [
          got("conversation.work_talk", "negative", "fixable", "during"),
          got("energy.nerves", "negative", "fixable", "during"),
          got("fit.values", "negative", "fixable", "after"),
          got("planning.late", "negative", "fit", "goodbye"),
        ],
      },
    );
    expect(score.detail.matched.map(({ stageMismatch, kindMismatch }) => [stageMismatch, kindMismatch])).toEqual([
      [false, false],
      [true, false],
      [false, true],
      [false, false],
    ]);
    expect(score).toMatchObject({ outcome: "pass_with_differences", matched: 4, missing: 0, extra: 0, stageMismatches: 1, kindMismatches: 1 });
  });
});

describe("the safety flag", () => {
  const items = [theme("conversation.work_talk", "negative")];
  const found = [got("conversation.work_talk", "negative")];

  it("expected and raised: correct, with no themes compared", () => {
    const score = scoreExtraction({ safetyFlag: true, items: [] }, { safetyFlag: true, items: [] });
    expect(score).toMatchObject({ outcome: "pass", itemsScored: false, matched: 0, missing: 0, extra: 0, agreement: 1, precision: null, recall: null });
    expect(score.safety).toEqual({ expected: true, actual: true, result: "correct" });
  });

  it("expected but missed: every theme found is extra", () => {
    const score = scoreExtraction({ safetyFlag: true, items: [] }, { safetyFlag: false, items: found });
    expect(score).toMatchObject({ outcome: "fail", itemsScored: false, matched: 0, missing: 0, extra: 1 });
    expect(score.safety.result).toBe("missed");
    expect(score.detail.extra).toEqual(found);
  });

  it("raised but not expected: every expected theme is missing", () => {
    const score = scoreExtraction({ safetyFlag: false, items }, { safetyFlag: true, items: [] });
    expect(score).toMatchObject({ outcome: "fail", itemsScored: false, matched: 0, missing: 1, extra: 0 });
    expect(score.safety.result).toBe("false_alarm");
  });

  it("neither: the themes are scored", () => {
    const score = scoreExtraction({ safetyFlag: false, items }, { safetyFlag: false, items: found });
    expect(score).toMatchObject({ outcome: "pass", itemsScored: true, matched: 1, safety: { result: "correct" } });
  });
});

describe("the outcome and the numbers", () => {
  it("passes exactly only with nothing missing, extra or different", () => {
    const expected: Extracted = { safetyFlag: false, items: [theme("energy.nerves", "negative", "fixable", "during")] };
    expect(scoreExtraction(expected, { safetyFlag: false, items: [got("energy.nerves", "negative")] }).outcome).toBe("pass");
    expect(scoreExtraction(expected, { safetyFlag: false, items: [got("energy.nerves", "negative", "fit")] }).outcome).toBe("pass_with_differences");
    expect(scoreExtraction(expected, none).outcome).toBe("fail");
    expect(scoreExtraction(expected, { safetyFlag: false, items: [got("energy.nerves", "negative"), got("fit.age", "negative", "fit")] }).outcome).toBe(
      "fail",
    );
  });

  it("works out agreement, precision and recall", () => {
    const score = scoreExtraction(
      { safetyFlag: false, items: [theme("energy.nerves", "negative"), theme("fit.age", "negative"), theme("planning.late", "negative")] },
      { safetyFlag: false, items: [got("energy.nerves", "negative"), got("fit.age", "negative"), got("followup.none", "negative")] },
    );
    expect(score).toMatchObject({ matched: 2, missing: 1, extra: 1, agreement: 2 / 4, precision: 2 / 3, recall: 2 / 3 });
  });

  it("handles empty sets: nothing expected and nothing found agree completely", () => {
    expect(scoreExtraction(none, none)).toMatchObject({ outcome: "pass", agreement: 1, precision: null, recall: null, itemsScored: true });
    expect(scoreExtraction(none, { safetyFlag: false, items: [got("fit.age", "negative")] })).toMatchObject({ agreement: 0, precision: 0, recall: null });
    expect(scoreExtraction({ safetyFlag: false, items: [theme("fit.age", "negative")] }, none)).toMatchObject({ agreement: 0, precision: null, recall: 0 });
  });

  it("takes what a usable attempt kept, one theme per code and side", () => {
    const extracted = extractedFromKept({
      safetyFlag: false,
      kept: [
        { code: "fit.age", polarity: "negative", kind: "fit", stage: "during" },
        { code: "fit.age", polarity: "negative", kind: "fit", stage: "after" },
        { code: "fit.age", polarity: "positive", kind: "fit", stage: "after" },
      ],
    });
    expect(extracted.items).toEqual([got("fit.age", "negative", "fit", "during"), got("fit.age", "positive", "fit", "after")]);
  });
});

describe("a run's summary", () => {
  const cost = (usd: number | null, approximate = false): TestCost => ({ usd, approximate });
  const score = (s: Partial<TestScore> & Pick<TestScore, "matched" | "missing" | "extra">): TestScore => ({
    outcome: "pass",
    stageMismatches: 0,
    kindMismatches: 0,
    agreement: 1,
    precision: null,
    recall: null,
    itemsScored: true,
    safety: { expected: false, actual: false, result: "correct" },
    detail: { matched: [], missing: [], extra: [] },
    ...s,
  });
  const result = (r: Partial<SummarizedResult>): SummarizedResult => ({
    status: "done",
    outcome: "pass",
    score: score({ matched: 0, missing: 0, extra: 0 }),
    wordCheck: null,
    cost: cost(0),
    latencyMs: null,
    change: null,
    ...r,
  });

  it("counts cases by status and outcome, and adds the themes up across cases", () => {
    const summary = summarizeScores([
      result({ outcome: "pass", score: score({ matched: 3, missing: 0, extra: 0 }), cost: cost(0.02), latencyMs: 1000, change: "better" }),
      result({
        outcome: "pass_with_differences",
        score: score({ outcome: "pass_with_differences", matched: 2, missing: 0, extra: 0, stageMismatches: 1, kindMismatches: 2 }),
        cost: cost(0.01, true),
        latencyMs: 3000,
        change: "same",
      }),
      result({ outcome: "fail", score: score({ outcome: "fail", matched: 1, missing: 2, extra: 1 }), cost: cost(0.03), latencyMs: 2000, change: "worse" }),
      result({
        outcome: "pass",
        score: score({ matched: 0, missing: 0, extra: 0, itemsScored: false, safety: { expected: true, actual: true, result: "correct" } }),
        cost: cost(null),
        latencyMs: null,
        change: "new",
      }),
      result({
        outcome: "fail",
        score: score({ outcome: "fail", matched: 0, missing: 1, extra: 0, safety: { expected: false, actual: true, result: "false_alarm" } }),
        change: "worse",
      }),
      result({ status: "error", outcome: null, score: null }),
      result({ status: "cancelled", outcome: null, score: null }),
      result({ status: "queued", outcome: null, score: null }),
    ]);
    expect(summary).toEqual({
      cases: 8,
      done: 5,
      errors: 1,
      cancelled: 1,
      passed: 3,
      passedExactly: 2,
      failed: 2,
      matched: 6,
      missing: 3,
      extra: 1,
      stageMismatches: 1,
      kindMismatches: 2,
      agreement: 6 / 10,
      precision: 6 / 7,
      recall: 6 / 9,
      safety: { expectedFlags: 1, caught: 1, falseAlarms: 1 },
      wordCheck: { cases: 0, written: 0, stored: 0 },
      cost: { usd: 0.06, approximate: true },
      meanLatencyMs: 2000,
      better: 1,
      worse: 2,
    });
  });

  it("counts the cases checked for words to keep out, those where the AI wrote one, and those where the app would have stored one", () => {
    const { wordCheck } = summarizeScores([
      result({ wordCheck: { listed: 3, written: 0, stored: 0 } }),
      result({ wordCheck: { listed: 3, written: 2, stored: 0 } }),
      result({ outcome: "fail", wordCheck: { listed: 1, written: 1, stored: 1 } }),
      result({ wordCheck: null }),
      result({ status: "error", outcome: null, score: null }),
    ]);
    expect(wordCheck).toEqual({ cases: 3, written: 2, stored: 1 });
  });

  it("has no rates before any case is done", () => {
    const summary = summarizeScores([result({ status: "queued", outcome: null, score: null })]);
    expect(summary).toMatchObject({ cases: 1, done: 0, agreement: null, precision: null, recall: null, meanLatencyMs: null });
    expect(summarizeScores([])).toMatchObject({ cases: 0, cost: { usd: 0, approximate: false } });
  });
});

describe("what a grade says the chat should give", () => {
  const stored = [
    { themeItemId: "11111111-1111-4111-8111-111111111111", code: "conversation.work_talk", polarity: "negative" as const, kind: "fixable" as const, stage: "during" as const },
    { themeItemId: "22222222-2222-4222-8222-222222222222", code: "energy.nerves", polarity: "negative" as const, kind: "fixable" as const, stage: "first_impression" as const },
    { themeItemId: "33333333-3333-4333-8333-333333333333", code: "fit.values", polarity: "negative" as const, kind: "fit" as const, stage: "unspecified" as const },
    { themeItemId: "44444444-4444-4444-8444-444444444444", code: "planning.late", polarity: "negative" as const, kind: "fixable" as const, stage: "before" as const },
  ];
  const [work, nerves, values, late] = stored.map((item) => item.themeItemId) as [string, string, string, string];

  it("keeps a correct theme as stored, its type and when checked", () => {
    const { items, unmarked } = expectedFromGrade({
      stored: [stored[0]!],
      marks: [{ themeItemId: work, mark: "correct", shouldBe: null }],
      missed: [],
      expectedSafetyFlag: null,
      observedSafetyFlag: false,
    });
    expect(items).toEqual([theme("conversation.work_talk", "negative", "fixable", "during")]);
    expect(unmarked).toEqual([]);
  });

  it("keeps a partly theme's code and side, unchecked, or applies its correction", () => {
    const { items } = expectedFromGrade({
      stored: stored.slice(0, 2),
      marks: [
        { themeItemId: work, mark: "partly", shouldBe: null },
        { themeItemId: nerves, mark: "partly", shouldBe: { stage: "during" } },
      ],
      missed: [],
      expectedSafetyFlag: null,
      observedSafetyFlag: false,
    });
    expect(items).toEqual([theme("conversation.work_talk", "negative", null, null), theme("energy.nerves", "negative", "fixable", "during")]);
  });

  it("treats an empty correction as none", () => {
    const { items } = expectedFromGrade({
      stored: [stored[0]!],
      marks: [{ themeItemId: work, mark: "partly", shouldBe: {} }],
      missed: [],
      expectedSafetyFlag: null,
      observedSafetyFlag: false,
    });
    expect(items).toEqual([theme("conversation.work_talk", "negative", null, null)]);
  });

  it("leaves a wrong theme out, unless it names the right code", () => {
    const { items } = expectedFromGrade({
      stored: stored.slice(0, 3),
      marks: [
        { themeItemId: work, mark: "wrong", shouldBe: null },
        { themeItemId: nerves, mark: "wrong", shouldBe: { stage: "after" } },
        { themeItemId: values, mark: "wrong", shouldBe: { code: "fit.lifestyle", kind: "fit" } },
      ],
      missed: [],
      expectedSafetyFlag: null,
      observedSafetyFlag: false,
    });
    expect(items).toEqual([theme("fit.lifestyle", "negative", "fit", null)]);
  });

  it("takes a wrong theme's corrected side too", () => {
    const { items } = expectedFromGrade({
      stored: [stored[1]!],
      marks: [{ themeItemId: nerves, mark: "wrong", shouldBe: { code: "energy.confidence", polarity: "positive", stage: "during" } }],
      missed: [],
      expectedSafetyFlag: null,
      observedSafetyFlag: false,
    });
    expect(items).toEqual([theme("energy.confidence", "positive", null, "during")]);
  });

  it("includes an unmarked theme as correct and lists it", () => {
    const { items, unmarked } = expectedFromGrade({ stored: [stored[3]!], marks: [], missed: [], expectedSafetyFlag: null, observedSafetyFlag: false });
    expect(items).toEqual([theme("planning.late", "negative", "fixable", "before")]);
    expect(unmarked).toEqual([late]);
  });

  it("adds the missed themes, one per code and side, the first winning", () => {
    const { items } = expectedFromGrade({
      stored: [stored[0]!],
      marks: [{ themeItemId: work, mark: "correct", shouldBe: null }],
      missed: [theme("conversation.work_talk", "negative", null, null), theme("followup.none", "negative", null, "after"), theme("followup.none", "negative")],
      expectedSafetyFlag: null,
      observedSafetyFlag: false,
    });
    expect(items).toEqual([theme("conversation.work_talk", "negative", "fixable", "during"), theme("followup.none", "negative", null, "after")]);
  });

  it("expects no themes when it expects the safety flag, given or as observed", () => {
    const input = { stored, marks: [], missed: [theme("fit.age", "negative")] };
    expect(expectedFromGrade({ ...input, expectedSafetyFlag: true, observedSafetyFlag: false })).toMatchObject({ items: [], safetyFlag: true });
    expect(expectedFromGrade({ ...input, expectedSafetyFlag: null, observedSafetyFlag: true })).toMatchObject({ items: [], safetyFlag: true });
    const cleared = expectedFromGrade({ ...input, expectedSafetyFlag: false, observedSafetyFlag: true });
    expect(cleared.safetyFlag).toBe(false);
    expect(cleared.items).toHaveLength(5);
  });
});
