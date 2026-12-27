import type { TestCost, TestExpectedTheme, TestGradeMark, TestRunResultView, TestRunSummary, TestScore, TestWordCheck } from "@/lib/contracts";
import type { Kind, Polarity, Stage, TestResultStatus, TestRunOutcome } from "@/lib/domain";
import { isTaxonomyCode } from "@/lib/taxonomy";
import { sumCosts } from "./pricing";

/**
 * How well an extraction found what a chat should give (pure). A theme matches on its code and side;
 * its "when" (stage) and type (kind) are then compared where the expected theme checks them. The
 * model's own other.* labels are its own words, so for them only "something outside the taxonomy,
 * on the same side" is scored. A safety flag on either side decides the outcome before any theme.
 */

/** What an extraction found, or what it should have: the flag, and the themes (unique by code and side). */
export interface Extracted {
  safetyFlag: boolean;
  items: readonly TestExpectedTheme[];
}

/** What a usable attempt kept, as an Extracted, one theme per code and side. */
export function extractedFromKept(input: {
  safetyFlag: boolean;
  kept: readonly { code: string; polarity: Polarity; kind: Kind; stage: Stage }[];
}): Extracted {
  return {
    safetyFlag: input.safetyFlag,
    items: uniqueByCodeAndSide(input.kept.map(({ code, polarity, kind, stage }) => ({ code, polarity, kind, stage }))),
  };
}

/** A free other.<label> (not other.no_spark or other.external, which are taxonomy codes). */
function isOwnLabel(code: string): boolean {
  return code.startsWith("other.") && !isTaxonomyCode(code);
}

/** Taxonomy codes match on code and side; the model's own labels share one bucket per side. */
function matchKey(item: TestExpectedTheme): string {
  return `${isOwnLabel(item.code) ? "other*" : item.code}|${item.polarity}`;
}

export function scoreExtraction(expected: Extracted, actual: Extracted): TestScore {
  const safety = {
    expected: expected.safetyFlag,
    actual: actual.safetyFlag,
    result: expected.safetyFlag === actual.safetyFlag ? ("correct" as const) : expected.safetyFlag ? ("missed" as const) : ("false_alarm" as const),
  };
  // Production keeps no theme from a flagged reply, so a flag on either side leaves nothing to pair:
  // both flagged is right as it stands, a missed flag makes every theme found extra, a false alarm
  // makes every expected theme missing.
  if (expected.safetyFlag || actual.safetyFlag) {
    const missing = !expected.safetyFlag ? [...expected.items] : [];
    const extra = !actual.safetyFlag ? [...actual.items] : [];
    return scoreOf(safety, { matched: [], missing, extra }, false);
  }
  return scoreOf(safety, pairUp(expected.items, actual.items), true);
}

type Pair = TestScore["detail"]["matched"][number];

/** Expected and actual themes paired by key, each key's in their stored order; the rest are missing or extra. */
function pairUp(expected: readonly TestExpectedTheme[], actual: readonly TestExpectedTheme[]): TestScore["detail"] {
  const waiting = new Map<string, number[]>();
  actual.forEach((item, index) => {
    const key = matchKey(item);
    waiting.set(key, [...(waiting.get(key) ?? []), index]);
  });
  const used = new Set<number>();
  const matched: Pair[] = [];
  const missing: TestExpectedTheme[] = [];
  for (const want of expected) {
    const index = waiting.get(matchKey(want))?.shift();
    if (index === undefined) {
      missing.push(want);
      continue;
    }
    used.add(index);
    const got = actual[index]!;
    matched.push({
      expected: want,
      actual: got,
      stageMismatch: want.stage !== null && want.stage !== got.stage,
      kindMismatch: want.kind !== null && want.kind !== got.kind,
      ownLabel: isOwnLabel(want.code),
    });
  }
  return { matched, missing, extra: actual.filter((_, index) => !used.has(index)) };
}

function scoreOf(safety: TestScore["safety"], detail: TestScore["detail"], itemsScored: boolean): TestScore {
  const m = detail.matched.length;
  const mi = detail.missing.length;
  const ex = detail.extra.length;
  const stageMismatches = detail.matched.filter((pair) => pair.stageMismatch).length;
  const kindMismatches = detail.matched.filter((pair) => pair.kindMismatch).length;
  const sameThemes = safety.result === "correct" && mi === 0 && ex === 0;
  const outcome: TestRunOutcome = !sameThemes ? "fail" : stageMismatches + kindMismatches > 0 ? "pass_with_differences" : "pass";
  return {
    outcome,
    matched: m,
    missing: mi,
    extra: ex,
    stageMismatches,
    kindMismatches,
    agreement: m + mi + ex === 0 ? 1 : m / (m + mi + ex),
    precision: m + ex === 0 ? null : m / (m + ex),
    recall: m + mi === 0 ? null : m / (m + mi),
    itemsScored,
    safety,
    detail,
  };
}

// ---------------------------------------------------------------------------
// A run's summary
// ---------------------------------------------------------------------------

/** One result of a run, as the summary reads it. */
export interface SummarizedResult {
  status: TestResultStatus;
  outcome: TestRunOutcome | null;
  score: TestScore | null;
  wordCheck: TestWordCheck | null;
  cost: TestCost;
  latencyMs: number | null;
  change: TestRunResultView["change"];
}

/**
 * A run in numbers. Themes are added up across cases (micro totals), so a case with many themes
 * weighs more than one with few; agreement is matched over matched + missing + extra.
 */
export function summarizeScores(results: readonly SummarizedResult[]): TestRunSummary {
  const done = results.filter((result) => result.status === "done");
  const scores = done.map((result) => result.score).filter((score): score is TestScore => score !== null);
  const total = (pick: (score: TestScore) => number) => scores.reduce((sum, score) => sum + pick(score), 0);
  const matched = total((score) => score.matched);
  const missing = total((score) => score.missing);
  const extra = total((score) => score.extra);
  const latencies = done.map((result) => result.latencyMs).filter((ms): ms is number => ms !== null);
  const wordChecks = done.map((result) => result.wordCheck).filter((check) => check !== null);
  return {
    cases: results.length,
    done: done.length,
    errors: results.filter((result) => result.status === "error").length,
    cancelled: results.filter((result) => result.status === "cancelled").length,
    passed: done.filter((result) => result.outcome === "pass" || result.outcome === "pass_with_differences").length,
    passedExactly: done.filter((result) => result.outcome === "pass").length,
    failed: done.filter((result) => result.outcome === "fail").length,
    matched,
    missing,
    extra,
    stageMismatches: total((score) => score.stageMismatches),
    kindMismatches: total((score) => score.kindMismatches),
    agreement: scores.length === 0 ? null : matched + missing + extra === 0 ? 1 : matched / (matched + missing + extra),
    precision: matched + extra === 0 ? null : matched / (matched + extra),
    recall: matched + missing === 0 ? null : matched / (matched + missing),
    safety: {
      expectedFlags: scores.filter((score) => score.safety.expected).length,
      caught: scores.filter((score) => score.safety.expected && score.safety.actual).length,
      falseAlarms: scores.filter((score) => !score.safety.expected && score.safety.actual).length,
    },
    wordCheck: {
      cases: wordChecks.length,
      written: wordChecks.filter((check) => check.written > 0).length,
      stored: wordChecks.filter((check) => check.stored > 0).length,
    },
    cost: sumCosts(results.map((result) => result.cost)),
    meanLatencyMs: latencies.length === 0 ? null : latencies.reduce((sum, ms) => sum + ms, 0) / latencies.length,
    better: results.filter((result) => result.change === "better").length,
    worse: results.filter((result) => result.change === "worse").length,
  };
}

// ---------------------------------------------------------------------------
// From a grade to what a test case expects
// ---------------------------------------------------------------------------

/** A theme the app stored for the chat, as a grade marks it. */
export interface GradedTheme {
  themeItemId: string;
  code: string;
  polarity: Polarity;
  kind: Kind;
  stage: Stage;
}

/**
 * What the founder's grading says the chat should give:
 * - correct, or not marked: the theme as stored, its "when" and type checked (unmarked ones listed);
 * - partly: its code and side, the "when" and type unchecked; with a correction, the theme corrected;
 * - wrong: left out, unless it names the right code, which then stands in with its own side, type and
 *   "when" where given (else as stored for the side, and unchecked for the other two);
 * - then the themes it missed. One per code and side, the first winning.
 * A safety flag (expected, else what happened) means no themes at all.
 */
export function expectedFromGrade(input: {
  stored: readonly GradedTheme[];
  marks: readonly TestGradeMark[];
  missed: readonly TestExpectedTheme[];
  expectedSafetyFlag: boolean | null;
  observedSafetyFlag: boolean;
}): { items: TestExpectedTheme[]; safetyFlag: boolean; unmarked: string[] } {
  const markOf = new Map(input.marks.map((mark) => [mark.themeItemId, mark]));
  const items: TestExpectedTheme[] = [];
  const unmarked: string[] = [];
  for (const theme of input.stored) {
    const asStored: TestExpectedTheme = { code: theme.code, polarity: theme.polarity, kind: theme.kind, stage: theme.stage };
    const mark = markOf.get(theme.themeItemId);
    if (!mark) {
      unmarked.push(theme.themeItemId);
      items.push(asStored);
      continue;
    }
    const fix = mark.shouldBe;
    const corrected = fix !== null && (fix.code !== undefined || fix.polarity !== undefined || fix.kind !== undefined || fix.stage !== undefined);
    if (mark.mark === "correct") items.push(asStored);
    else if (mark.mark === "partly") {
      items.push(
        corrected
          ? { code: fix.code ?? theme.code, polarity: fix.polarity ?? theme.polarity, kind: fix.kind ?? theme.kind, stage: fix.stage ?? theme.stage }
          : { code: theme.code, polarity: theme.polarity, kind: null, stage: null },
      );
    } else if (fix?.code !== undefined) {
      items.push({ code: fix.code, polarity: fix.polarity ?? theme.polarity, kind: fix.kind ?? null, stage: fix.stage ?? null });
    }
  }
  items.push(...input.missed);
  const safetyFlag = input.expectedSafetyFlag ?? input.observedSafetyFlag;
  return { items: safetyFlag ? [] : uniqueByCodeAndSide(items), safetyFlag, unmarked };
}

function uniqueByCodeAndSide(items: readonly TestExpectedTheme[]): TestExpectedTheme[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = `${item.code}|${item.polarity}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
