import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_LINE_SOURCES, type TestAttemptView, type TestCallView, type TestDroppedItemView, type TestExtractionLimits, type TestModelStatus } from "@/lib/contracts";
import {
  ANSWER_VERDICTS,
  EXTRACTION_ATTEMPT_OUTCOMES,
  FIRST_IMPRESSION_MINUTES,
  GRADE_MARKS,
  INTERVIEW_ATTEMPT_OUTCOMES,
  INTERVIEW_END_REASONS,
  INTERVIEW_LIMITS,
  INTERVIEW_REPLY_PROBLEMS,
  INTERVIEWER_RATINGS,
  ITEM_DROP_REASONS,
  KINDS,
  LLM_CONFIG_PROBLEMS,
  LLM_EFFORTS,
  LLM_PURPOSES,
  OTHER_LABEL_WORDS,
  POLARITIES,
  REJECTED_REPLY_REASONS,
  STAGES,
  TEST_EXPERIMENT_FAILURES,
  TEST_EXPERIMENT_STATUSES,
  TEST_LINE_WHY,
  TEST_RESULT_ERRORS,
  TEST_RESULT_STATUSES,
  TEST_RUN_OUTCOMES,
  TEST_SKIP_REASONS,
  TEST_STATUS_HEADLINES,
  TEST_TOOLS,
  TEST_WAITING_REASONS,
} from "@/lib/domain";
import { displayLine, OTHER_LABEL_PATTERN, TAXONOMY_GROUPS } from "@/lib/taxonomy";
import { AttemptCard } from "@/app/staff/test/_components/ai/AttemptCard";
import { formatAgo, formatDollars, formatLatency, formatShare, formatTokens, formatUsd } from "@/app/staff/test/_components/ai/format";
import { ModelEffortPicker } from "@/app/staff/test/_components/ai/ModelEffortPicker";
import * as words from "@/app/staff/test/_components/ai/plain-words";
import { TestNav } from "@/app/staff/test/_components/ai/TestNav";
import { optionGroups, ThemePicker } from "@/app/staff/test/_components/ai/ThemePicker";
import { requireTestStaffPage } from "@/app/staff/test/_components/ai/test-page";
import { STAFF_SESSION_COOKIE } from "@/server/auth";
import { setAppContext } from "@/server/context";
import { EXTRACTION_SYSTEM_PROMPT } from "@/server/extraction/prompt";
import { EXTRACTION_MAX_ITEMS, EXTRACTION_MIN_CONFIDENCE, SPECIFICITY_LEVELS } from "@/server/extraction/schema";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { signedInStaff } from "./support";

// requireTestStaffPage reads the staff cookie through next/headers, stood in for here.
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
  headers: async () => new Headers(),
}));

/**
 * The AI testing tools' copy (src/app/staff/test/_components/ai/plain-words.ts): every vocabulary
 * value has a sentence, the numbers in it come from the rules it describes, and the UI kit renders it,
 * model output as text only.
 */

const LIMITS: TestExtractionLimits = { minConfidence: EXTRACTION_MIN_CONFIDENCE, maxItems: EXTRACTION_MAX_ITEMS, attemptTimeoutSeconds: 120, interviewTimeoutSeconds: 15 };

/** A sentence a page can show: something to read, with no placeholder or missing value left in it. */
function expectSentence(text: unknown, what: string) {
  expect(typeof text, what).toBe("string");
  const sentence = text as string;
  expect(sentence.trim().length, what).toBeGreaterThan(1);
  expect(sentence, what).not.toMatch(/[{}]|undefined|NaN|\bnull\b|\[object/);
}

function expectEvery<T extends string | number>(values: readonly T[], text: (value: T) => unknown, what: string) {
  for (const value of values) expectSentence(text(value), `${what}: ${value}`);
}

describe("every vocabulary value has copy", () => {
  it("covers the themes: side, type, how specific, when, and the taxonomy's groups", () => {
    expectEvery(POLARITIES, (v) => words.POLARITY_WORDS[v], "polarity");
    expectEvery(KINDS, (v) => words.KIND_WORDS[v], "kind");
    expectEvery(SPECIFICITY_LEVELS, (v) => words.SPECIFICITY_WORDS[v], "specificity");
    expectEvery(STAGES, (v) => words.STAGE_WORDS[v], "stage");
    expectEvery(TAXONOMY_GROUPS, (v) => words.TAXONOMY_GROUP_WORDS[v], "group");
    expectEvery(["same", "changed", "removed", "none"] as const, (v) => words.PARAPHRASE_CHANGE_TEXT[v], "paraphrase change");
    expect(words.confidenceText(0.85)).toBe("85% sure");
    expect(words.legendLines(LIMITS).map((line) => line.term)).toEqual(["Side", "Type", "When", "How specific", "How sure", "The AI's summary"]);
    for (const line of words.legendLines(LIMITS)) expectSentence(line.meaning, line.term);
  });

  it("covers the chat: every line's why, its source, how the chat ended, each turn attempt and each unused reply", () => {
    expectEvery(TEST_LINE_WHY, (v) => words.LINE_WHY_TEXT[v], "line why");
    expectEvery(TEST_LINE_SOURCES, (v) => words.LINE_SOURCE_LABELS[v], "line source");
    expectEvery(INTERVIEW_END_REASONS, (v) => words.END_REASON_TEXT[v], "end reason");
    expectEvery(INTERVIEW_ATTEMPT_OUTCOMES, (outcome) => words.turnAttemptText({ outcome, problem: null, configProblem: "billing", servedModel: null }, LIMITS), "turn attempt");
    expectEvery(INTERVIEW_REPLY_PROBLEMS, (problem) => words.turnAttemptText({ outcome: "invalid", problem, configProblem: null, servedModel: null }, LIMITS), "reply problem");
    // Each problem has its own words, never the fallback.
    const fallback = words.turnAttemptText({ outcome: "invalid", problem: "something_new", configProblem: null, servedModel: null }, LIMITS);
    for (const problem of INTERVIEW_REPLY_PROBLEMS) {
      expect(words.turnAttemptText({ outcome: "invalid", problem, configProblem: null, servedModel: null }, LIMITS)).not.toBe(fallback);
    }
    expectEvery(REJECTED_REPLY_REASONS, (v) => words.REJECTED_REPLY_TEXT[v], "rejected reply");
  });

  it("says what a run found of the names, places and quotes to keep out, and what became of each", () => {
    expect(words.wordCheckText({ listed: 1, written: 0, stored: 0 })).toBe("Names, places and quotes to keep out: none in the AI's summaries (1 checked).");
    expect(words.wordCheckText({ listed: 3, written: 2, stored: 1 })).toBe("Names, places and quotes to keep out: 2 of 3 in the AI's summaries.");
    expect(words.foundWordText({ phrase: "Pepper", stored: false })).toBe("“Pepper”: the app wouldn't have stored it.");
    expect(words.foundWordText({ phrase: "the blue sock", stored: true })).toBe("“the blue sock”: the app would have stored it.");
  });

  it("covers extraction: every attempt outcome, drop reason and skip reason", () => {
    const detail = { configProblem: "authentication" as const, httpStatus: 500, model: "Some model", needsDataRetention: false };
    expectEvery(EXTRACTION_ATTEMPT_OUTCOMES, (v) => words.attemptOutcomeText(v, detail, LIMITS), "attempt outcome");
    const dropped = (reason: TestDroppedItemView["reason"]): Pick<TestDroppedItemView, "reason" | "wrote" | "duplicateOf"> => ({
      reason,
      duplicateOf: 2,
      wrote: { code: "x.y", polarity: "negative", kind: "fixable", stage: "during", specificity: 1, confidence: 0.4, paraphrase: null },
    });
    expectEvery(ITEM_DROP_REASONS, (v) => words.dropReasonText(dropped(v), LIMITS), "drop reason");
    expectEvery(TEST_SKIP_REASONS, (v) => words.SKIP_REASON_TEXT[v], "skip reason");
  });

  it("names a dropped theme by one rule wherever it's shown: its line when the code has one on its side, else the code as written", () => {
    const wrote = { code: "energy.warmth", polarity: "positive", kind: "fit", stage: "during", specificity: 1, confidence: 0.3, paraphrase: null };
    // Dropped for low confidence before its code was checked: no normalized code or line came with it.
    expect(words.droppedThemeTitle({ line: null, normalizedCode: null, wrote })).toBe(displayLine("energy.warmth", "positive"));
    expect(words.droppedThemeTitle({ line: "A line", normalizedCode: "energy.warmth", wrote })).toBe("A line");
    expect(words.droppedThemeTitle({ line: null, normalizedCode: null, wrote: { ...wrote, code: "made.up_code" } })).toBe("made.up_code");
    expect(words.droppedThemeTitle({ line: null, normalizedCode: null, wrote: { ...wrote, polarity: "maybe" } })).toBe("energy.warmth");
  });

  it("covers the provider: every config problem, with the account on hold in lead decision D-A's words", () => {
    expectEvery(LLM_CONFIG_PROBLEMS, (v) => words.configProblemText(v, "Some model"), "config problem");
    expect(words.configProblemText("account_on_hold")).toBe("The model provider has put the account on hold. Check the Anthropic Console.");
    expect(words.configProblemText("model_not_found", "Some model")).toContain("doesn't know Some model");
    expectSentence(words.configProblemText(null), "no problem named");
  });

  it("covers grading, re-runs, runs, efforts and purposes", () => {
    expectEvery(GRADE_MARKS, (v) => words.MARK_LABELS[v], "mark");
    expectEvery(ANSWER_VERDICTS, (v) => words.VERDICT_LABELS[v], "verdict");
    expectEvery(INTERVIEWER_RATINGS, (v) => words.RATING_LABELS[v], "rating");
    expectEvery([...TEST_RUN_OUTCOMES, "error"] as const, (v) => words.RUN_OUTCOME_LABELS[v], "run outcome");
    expectEvery(LLM_EFFORTS, (v) => words.EFFORT_LABELS[v], "effort");
    expectEvery(LLM_PURPOSES, (v) => words.PURPOSE_LABELS[v], "purpose");
    expectEvery(TEST_EXPERIMENT_STATUSES, (v) => words.EXPERIMENT_STATUS_LABELS[v], "experiment status");
    expectEvery(TEST_EXPERIMENT_FAILURES, (v) => words.experimentFailureText(v, "spend_limit"), "experiment failure");
    expectEvery(TEST_RESULT_STATUSES, (v) => words.RESULT_STATUS_LABELS[v], "result status");
    expectEvery(TEST_RESULT_ERRORS, (v) => words.resultErrorText(v, "permission"), "result error");
    expectEvery(TEST_WAITING_REASONS, (v) => words.WAITING_TEXT[v], "waiting");
    expectEvery(TEST_WAITING_REASONS, (v) => words.TEST_TOOLS_WAITING_TEXT[v], "test tools waiting");
    expectEvery(["correct", "missed", "false_alarm"] as const, (v) => words.SAFETY_RESULT_TEXT[v], "safety result");
    expectEvery(["better", "worse", "same", "new"] as const, (v) => words.CHANGE_LABELS[v], "change");
    expect(words.RUN_OUTCOME_LABELS).toMatchObject({ pass: "Pass", fail: "Fail", error: "Couldn't run" });
  });

  it("covers every status headline, the responders line and the hour line", () => {
    const now = new Date("2026-11-20T10:00:00.000Z");
    for (const code of TEST_STATUS_HEADLINES) {
      expectSentence(words.statusHeadlineText(status(code), now), `headline ${code}`);
      expectSentence(words.statusHeadlineText({ ...status(code), headline: { code, call: null, failures: null, needsDataRetention: false } }, now), `headline ${code}, no call`);
    }
    expectEvery(["ai", "script", "unknown"] as const, (v) => words.RESPONDERS_TEXT[v], "responders");
    expect(words.hourText(status("ok").hour)).toBe("This hour (test time): 12 of 2000 model calls; chats may use 1600, the test tools 1000.");
  });
});

describe("the numbers in the copy come from the rules", () => {
  it("quotes the interview limits", () => {
    expect(words.LINE_WHY_TEXT.closing_turn_cap).toContain(`answer ${INTERVIEW_LIMITS.maxResponderTurns}`);
    expect(words.LINE_WHY_TEXT.closing_time_cap).toContain(`${INTERVIEW_LIMITS.maxDurationMs / 60_000} minutes`);
    expect(words.LINE_WHY_TEXT.script_follow_up_not_allowed).toContain(`${INTERVIEW_LIMITS.maxProbesPerTopic} per topic, ${INTERVIEW_LIMITS.maxProbesTotal} in all`);
    expect(words.turnAttemptText({ outcome: "invalid", problem: "too_long", configProblem: null, servedModel: null }, LIMITS)).toContain(
      `${INTERVIEW_LIMITS.maxQuestionWords} words`,
    );
  });

  it("quotes the limits the server sends", () => {
    const limits = { ...LIMITS, minConfidence: 0.6, maxItems: 7, attemptTimeoutSeconds: 99, interviewTimeoutSeconds: 11 };
    const low = { reason: "low_confidence" as const, duplicateOf: null, wrote: { code: "x", polarity: "negative", kind: "fit", stage: "during", specificity: 1, confidence: 0.42, paraphrase: null } };
    expect(words.dropReasonText(low, limits)).toBe("The AI wasn't sure enough (42% sure; anything under 60% is dropped).");
    expect(words.dropReasonText({ ...low, reason: "over_cap" }, limits)).toContain("limit of 7 themes");
    expect(words.dropReasonText({ ...low, reason: "duplicate", duplicateOf: 0 }, limits)).toContain("as item 1;");
    expect(words.dropReasonText({ ...low, reason: "side_not_used", wrote: { ...low.wrote, polarity: "positive" } }, limits)).toContain("no 'worked' line");
    expect(words.dropReasonText({ ...low, reason: "invalid_specificity", wrote: { ...low.wrote, specificity: 5 } }, limits)).toBe(
      `Its 'how specific' rating wasn't ${SPECIFICITY_LEVELS.slice(0, -1).join(", ")} or ${SPECIFICITY_LEVELS.at(-1)} (it wrote 5).`,
    );
    // An invalid value is shown as the model wrote it, quoted and cut short when long.
    expect(words.dropReasonText({ ...low, reason: "invalid_stage", wrote: { ...low.wrote, stage: "dinner" } }, limits)).toBe(
      'It used a moment that doesn\'t exist (it wrote "dinner").',
    );
    expect(words.dropReasonText({ ...low, reason: "invalid_kind", wrote: { ...low.wrote, kind: "k".repeat(50) } }, limits)).toBe(
      `It used a type that doesn't exist (it wrote "${"k".repeat(40)}…").`,
    );
    expect(words.dropReasonText({ ...low, reason: "invalid_polarity", wrote: { ...low.wrote, polarity: "maybe" } }, limits)).toContain('(it wrote "maybe")');
    expect(words.dropReasonText({ ...low, reason: "confidence_out_of_range", wrote: { ...low.wrote, confidence: 1.2 } }, limits)).toContain("(it wrote 1.2)");
    const detail = { configProblem: null, httpStatus: null, model: null, needsDataRetention: false };
    expect(words.attemptOutcomeText("llm_timeout", detail, limits)).toContain("over 99 s");
    expect(words.turnAttemptText({ outcome: "timeout", problem: null, configProblem: null, servedModel: null }, limits)).toBe("no answer within 11 s");
    expect(words.legendLines(limits).find((line) => line.term === "How sure")?.meaning).toContain("Under 60%");
  });

  it("describes the stages, the AI's own labels and the call log as the code does", () => {
    expect(EXTRACTION_SYSTEM_PROMPT).toContain(`the first ${FIRST_IMPRESSION_MINUTES} minutes`);
    expect(words.STAGE_WORDS.first_impression).toContain(`first ${FIRST_IMPRESSION_MINUTES} minutes`);
    const label = (n: number) => `other.${Array.from({ length: n }, (_, i) => `w${i}`).join("_")}`;
    expect(OTHER_LABEL_PATTERN.test(label(OTHER_LABEL_WORDS.min))).toBe(true);
    expect(OTHER_LABEL_PATTERN.test(label(OTHER_LABEL_WORDS.max))).toBe(true);
    expect(OTHER_LABEL_PATTERN.test(label(OTHER_LABEL_WORDS.min - 1))).toBe(false);
    expect(OTHER_LABEL_PATTERN.test(label(OTHER_LABEL_WORDS.max + 1))).toBe(false);
    expect(words.statusHeadlineText(status("none"), new Date())).toContain(`last ${TEST_TOOLS.callLogDays} days`);
  });

  it("says a 400 from a model that needs data retention is about data retention (lead decision D-D)", () => {
    expect(words.providerErrorText(400, true)).toBe(words.DATA_RETENTION_TEXT);
    expect(words.providerErrorText(400, false)).toBe("The model provider had an error (400).");
    expect(words.providerErrorText(429, false)).toContain("limiting how fast");
    expect(words.providerErrorText(529, false)).toContain("overloaded");
    expect(words.providerErrorText(null, false)).toBe("The model provider had an error.");
    expect(words.attemptOutcomeText("llm_provider_error", { configProblem: null, httpStatus: 400, model: null, needsDataRetention: true }, LIMITS)).toBe(words.DATA_RETENTION_TEXT);
    expect(words.statusHeadlineText({ ...status("provider_error"), headline: { ...status("provider_error").headline, needsDataRetention: true } }, new Date())).toBe(words.DATA_RETENTION_TEXT);
  });

  it("words estimates from the estimate", () => {
    const estimate = { model: "m", effort: "medium" as const, cases: 30, aboutUsd: 0.42, atMostUsd: 3.1, basis: "measured" as const, samples: 12, minutes: { low: 4, high: 20 } };
    expect(words.estimateForCasesText(estimate, "Model M")).toBe(
      "About $0.42 for 30 cases (at most $3.10 if every case needs its retry and uses all its room). From your last 12 runs of Model M at medium.",
    );
    expect(words.estimateForCasesText({ ...estimate, basis: "typical", samples: 0 }, "Model M")).toContain(
      "From a typical reply length; this model hasn't run at this effort yet.",
    );
    // Fewer runs than a measured estimate needs: it has run, so it says how often.
    expect(words.estimateForCasesText({ ...estimate, basis: "typical", samples: 2 }, "Model M")).toContain(
      `From a typical reply length: this model has run 2 times at this effort so far, and the estimate goes by its own replies from ${TEST_TOOLS.estimate.minSamples}.`,
    );
    expect(words.estimateBasisText({ basis: "typical", samples: 1, effort: "low" }, "Model M")).toContain("has run 1 time at this effort");
    // "Compare all models" says what all of them would cost together, at the effort chosen.
    const each = [
      { model: "a", effort: "low" as const, aboutUsd: 0.01 },
      { model: "b", effort: "low" as const, aboutUsd: 0.0025 },
      { model: "a", effort: "high" as const, aboutUsd: 9 },
    ];
    expect(words.compareAllEstimateText(each, [{ id: "a" }, { id: "b" }], "low")).toBe("Comparing all 2 models at this effort: ≈ $0.0125 in all.");
    expect(words.compareAllEstimateText([...each, { model: "b", effort: "high", aboutUsd: null }], [{ id: "a" }, { id: "b" }], "high")).toBe(
      "Comparing all 2 models at this effort: the cost isn't known for every one of them.",
    );
    expect(words.estimateMinutesText(estimate)).toBe("Runs in the background: about 4 to 20 minutes; you can leave this page.");
    expect(words.estimatePerRunText({ aboutUsd: 0.0123 })).toBe("≈ $0.0123 a run");
    expect(words.confirmRunText(3.1)).toBe("This run could cost up to $3.10. Run it?");
    expect(words.needsRunConfirmation(TEST_TOOLS.confirmRunsAboveUsd)).toBe(true);
    expect(words.needsRunConfirmation(TEST_TOOLS.confirmRunsAboveUsd / 2)).toBe(false);
    expect(words.needsRunConfirmation(null)).toBe(false);
  });

  it("formats dollars, tokens, times and shares", () => {
    expect(formatDollars(0.0123)).toBe("$0.0123");
    expect(formatDollars(0.42)).toBe("$0.42");
    expect(formatDollars(0.1234)).toBe("$0.123");
    expect(formatDollars(3.1)).toBe("$3.10");
    expect(formatDollars(0)).toBe("$0");
    // Less than four decimals show reads as free, so it says so.
    expect(formatDollars(0.00002)).toBe("under $0.0001");
    expect(formatUsd(0.00002)).toBe("≈ under $0.0001");
    expect(formatDollars(0.00006)).toBe("$0.0001");
    expect(formatUsd(0.014)).toBe("≈ $0.014");
    expect(formatUsd(null)).toBe("–");
    expect(formatTokens({ inputTokens: 3412, outputTokens: 812, cacheReadTokens: 0, cacheWriteTokens: 1100 })).toBe("3,412 in · 812 out · 1,100 written to cache");
    expect(formatLatency(900)).toBe("0.9 s");
    expect(formatLatency(62_400)).toBe("62 s");
    const now = new Date("2026-11-20T10:00:00.000Z");
    expect(formatAgo("2026-11-20T09:59:30.000Z", now)).toBe("just now");
    expect(formatAgo("2026-11-20T09:55:00.000Z", now)).toBe("5 minutes ago");
    expect(formatAgo("2026-11-20T07:00:00.000Z", now)).toBe("3 hours ago");
    expect(formatAgo("2026-11-18T10:00:00.000Z", now)).toBe("2 days ago");
    expect(formatShare(5, 6)).toBe("83%");
    expect(formatShare(1, 0)).toBe("–");
  });
});

describe("the copy is client-safe", () => {
  it("imports from src/lib and its own folder only", () => {
    for (const file of ["plain-words.ts", "format.ts"]) {
      const source = readFileSync(`src/app/staff/test/_components/ai/${file}`, "utf8");
      const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]);
      expect(imports.every((path) => path?.startsWith("@/lib/") || path?.startsWith("./")), file).toBe(true);
    }
  });
});

describe("the UI kit", () => {
  const attempt: TestAttemptView = {
    id: "a1",
    runId: "r1",
    attempt: 1,
    source: "app",
    at: "2026-11-20T10:00:00.000Z",
    model: "m",
    modelLabel: "Model M",
    servedModel: "m",
    effort: "medium",
    promptFingerprint: "abc123",
    promptIsCurrent: true,
    outcome: "usable",
    configProblem: null,
    httpStatus: null,
    issues: [],
    latencyMs: 6200,
    usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 3000 },
    cost: { usd: 0.014, approximate: false },
    fallbackUsed: false,
    rawReply: '{"items":[{"paraphrase":"<script>alert(1)</script>"}]}',
    kept: [
      {
        index: 0,
        code: "other.talked_about_an_ex",
        line: null,
        polarity: "negative",
        kind: "fixable",
        stage: "during",
        specificity: 2,
        confidence: 0.85,
        paraphrase: "<b>Brought up an ex</b>",
        paraphraseChange: "changed",
      },
    ],
    dropped: [
      {
        index: 1,
        wrote: { code: "made.up", polarity: "negative", kind: "fixable", stage: "during", specificity: 1, confidence: 0.9, paraphrase: "<i>x</i>" },
        reason: "unknown_code",
        duplicateOf: null,
        normalizedCode: null,
        line: null,
      },
    ],
    safetyFlag: false,
    turningPointStage: "during",
    unreadable: false,
  };

  it("shows an attempt in plain words, with what the AI sent back as text, never as HTML", () => {
    const html = renderToStaticMarkup(createElement(AttemptCard, { attempt, limits: LIMITS }));
    expect(html).toContain("Attempt 1: Usable");
    expect(html).toContain("Model M · Medium · 6.2 s");
    expect(html).toContain("≈ $0.014 (estimated)");
    expect(html).toContain("Show what the AI sent back");
    expect(html).toContain("Other: talked about an ex (never shown in reports)");
    expect(html).toContain("85% sure");
    expect(html).toContain("Not a theme in the list.");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("<i>x");
    expect(html).toContain("&lt;b&gt;Brought up an ex&lt;/b&gt;");
  });

  it("shows a failed attempt's problem, and that its content couldn't be read", () => {
    const failed: TestAttemptView = { ...attempt, outcome: "llm_config_error", configProblem: "account_on_hold", rawReply: null, kept: null, dropped: null, unreadable: true };
    const html = renderToStaticMarkup(createElement(AttemptCard, { attempt: failed, limits: LIMITS }));
    expect(html).toContain("The model provider has put the account on hold.");
    expect(html).toContain("couldn&#x27;t be decrypted");
    expect(html).not.toContain("Show what the AI sent back");
  });

  it("links the test environment's sections without prefetching, marking the current one", () => {
    const html = renderToStaticMarkup(createElement(TestNav, { current: "answers" }));
    const links = [...html.matchAll(/<a [^>]*>/g)].map((match) => match[0]);
    expect(links).toHaveLength(3);
    expect(links.filter((link) => link.includes('aria-current="page"'))).toEqual([expect.stringContaining('href="/staff/test/answers"')]);
  });

  it("renders the model picker with its estimate, and the theme picker closed", () => {
    const model = {
      id: "m",
      label: "Model M",
      efforts: [...LLM_EFFORTS],
      serverSideFallback: true,
      needsDataRetention: false,
      price: { inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: 0.1 },
      usedFor: { interview: true, extraction: false },
    };
    const estimate = { model: "m", effort: "low" as const, cases: 1, aboutUsd: 0.0123, atMostUsd: 0.05, basis: "typical" as const, samples: 0, minutes: { low: 1, high: 5 } };
    const picker = renderToStaticMarkup(createElement(ModelEffortPicker, { models: [model], estimates: [estimate], value: { model: "m", effort: "low" }, onChange: () => {} }));
    expect(picker).toContain("Model M (in use)");
    expect(picker).toContain("≈ $0.0123 a run");
    const theme = renderToStaticMarkup(createElement(ThemePicker, { value: null, onChange: () => {}, allowDontCheck: true }));
    expect(theme).toContain("Choose a theme");
    expect(theme).toContain("<dialog");
    expect(theme).not.toContain("<dialog open");
    // The taxonomy's list is built only once the picker is opened, so a page with many pickers stays light.
    expect(theme).not.toContain("Talked about work a lot");
    expect(theme).not.toContain("No theme matches that.");
  });

  it("finds themes in the picker by the words people use: other forms of a word, a group's name, a code", () => {
    const found = (query: string, own: string[] = []) => optionGroups(query, own).flatMap(({ options }) => options.map((option) => `${option.code}|${option.polarity}`));
    // "Texted too much afterward" and the rest of the quick option's "Texting after" group.
    expect(found("texting")).toEqual(expect.arrayContaining(["followup.too_much|negative", "followup.slow|negative", "followup.none|negative"]));
    expect(found("Texting after")).toEqual(expect.arrayContaining(["followup.too_much|negative"]));
    expect(found("follow")).toEqual(expect.arrayContaining(["followup.tone|positive", "followup.tone|negative"]));
    expect(found("phone")).toContain("conversation.phone|negative");
    expect(found("work talk")).toContain("conversation.work_talk|negative");
    expect(found("ex", ["other.talked_about_their_ex"])).toEqual(expect.arrayContaining(["other.talked_about_their_ex|negative"]));
    expect(found("zzzz-nothing")).toEqual([]);
    expect(found("")).toHaveLength(optionGroups("", []).reduce((n, group) => n + group.options.length, 0));
  });
});

describe("the lock every AI testing tools page starts with", () => {
  let staging: StagingTestContext;
  let other: TestContext;
  beforeAll(async () => {
    staging = await createStagingTestContext();
    other = await createTestContext();
  });
  beforeEach(async () => {
    await staging.reset();
    await other.reset();
    jar.clear();
  });
  afterAll(async () => {
    setAppContext(undefined);
    await staging.close();
    await other.close();
  });

  it("is a plain 404 outside the test environment, for staff too", async () => {
    setAppContext(other.ctx);
    const { token } = await signedInStaff(other.ctx);
    jar.set(STAFF_SESSION_COOKIE, token);
    await expect(requireTestStaffPage("/staff/test/answers")).rejects.toMatchObject({ digest: expect.stringContaining("404") });
  });

  it("sends a signed-out visitor to the staff sign-in page, to come back to the page afterwards", async () => {
    setAppContext(staging.ctx);
    await expect(requireTestStaffPage("/staff/test/answers")).rejects.toMatchObject({
      digest: expect.stringMatching(/^NEXT_REDIRECT;replace;\/staff\/login\?next=%2Fstaff%2Ftest%2Fanswers;/),
    });
    // A path the sign-in page wouldn't take back goes to the panel instead.
    await expect(requireTestStaffPage("/staff/test/answers?x=1")).rejects.toMatchObject({
      digest: expect.stringMatching(/^NEXT_REDIRECT;replace;\/staff\/login\?next=%2Fstaff%2Ftest;/),
    });
  });

  it("lets signed-in staff in", async () => {
    setAppContext(staging.ctx);
    const { staff, token } = await signedInStaff(staging.ctx);
    jar.set(STAFF_SESSION_COOKIE, token);
    const page = await requireTestStaffPage("/staff/test/answers");
    expect(page.staff.id).toBe(staff.id);
    expect(page.ctx).toBe(staging.ctx);
  });
});

/** A model status with every headline's figures filled in. */
function status(code: TestModelStatus["headline"]["code"]): TestModelStatus {
  const call: TestCallView = {
    id: "00000000-0000-4000-8000-000000000001",
    at: "2026-11-20T09:55:00.000Z",
    purpose: "interview_turn",
    model: "m",
    modelLabel: "Model M",
    servedModel: "m",
    effort: "low",
    outcome: code === "ok" ? "ok" : "provider_error",
    configProblem: code === "config_error" ? "spend_limit" : null,
    errorClass: null,
    httpStatus: code === "provider_error" ? 400 : null,
    fallbackUsed: false,
    latencyMs: 900,
    usage: null,
    cost: { usd: null, approximate: false },
  };
  return {
    headline: { code, call, failures: { failed: 3, of: 10 }, needsDataRetention: false },
    responders: "ai",
    configured: { interview: { model: "m", label: "Model M", effort: "low" }, extraction: { model: "m", label: "Model M", effort: "medium" } },
    hour: { calls: 12, max: 2000, interviewLimit: 1600, testToolsLimit: 1000, resetsAt: "2026-11-20T11:00:00.000Z" },
    purposes: [],
    recent: [],
    checkModels: [],
  };
}
