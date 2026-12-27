import type {
  TestChatLine,
  TestDroppedItemView,
  TestEstimate,
  TestExtractionLimits,
  TestFoundWord,
  TestItemView,
  TestModelOption,
  TestModelStatus,
  TestRunResultView,
  TestScore,
  TestTurnAttemptView,
  TestWordCheck,
} from "@/lib/contracts";
import {
  FIRST_IMPRESSION_MINUTES,
  INTERVIEW_LIMITS,
  MODEL_DATA_RETENTION_DAYS,
  OTHER_LABEL_WORDS,
  TEST_TOOLS,
  type AnswerVerdict,
  type ExtractionAttemptOutcome,
  type GradeMark,
  type InterviewEndReason,
  type InterviewerRating,
  type InterviewReplyProblem,
  type ItemDropReason,
  type Kind,
  type LlmConfigProblem,
  type LlmEffort,
  type LlmFailureReason,
  type LlmPurpose,
  type Polarity,
  type RejectedReplyReason,
  type Stage,
  type TestExperimentFailure,
  type TestExperimentStatusCode,
  type TestLineWhy,
  type TestResultError,
  type TestResultStatus,
  type TestRunOutcome,
  type TestSkipReason,
  type TestStatusHeadline,
  type TestWaitingReason,
} from "@/lib/domain";
import { displayLine, isTaxonomyCode, type TaxonomyGroup } from "@/lib/taxonomy";
import { formatAgo, formatClockTime, formatDollars, formatLatency, formatUsd, plural } from "./format";

/**
 * Every sentence the AI testing tools show, in plain words for the founder. Client-safe (imports
 * src/lib only). Numbers come from the domain constants or from the limits the server sends, never
 * written here, so the copy can't drift from the rules it describes. Every vocabulary value has a
 * sentence; tests/staging/plain-words.test.ts checks each one.
 */

const percent = (fraction: number) => Math.round(fraction * 100);

/** "a, b or c". */
function orList(items: readonly string[]): string {
  return items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}
const DURATION_MINUTES = INTERVIEW_LIMITS.maxDurationMs / 60_000;

// ---------------------------------------------------------------------------
// Themes
// ---------------------------------------------------------------------------

export const POLARITY_WORDS: Record<Polarity, string> = { positive: "Worked", negative: "Didn't work" };

export const KIND_WORDS: Record<Kind, string> = {
  fixable: "Something they could change",
  fit: "About fit",
  no_spark: "No spark",
  external: "Their own situation",
};

export const SPECIFICITY_WORDS: Record<0 | 1 | 2, string> = { 0: "Vague", 1: "General", 2: "A concrete moment" };
/** "0, 1 or 2". */
const SPECIFICITY_LEVEL_LIST = orList(Object.keys(SPECIFICITY_WORDS));

export const STAGE_WORDS: Record<Stage, string> = {
  before: "Before meeting",
  first_impression: `First impression (about the first ${FIRST_IMPRESSION_MINUTES} minutes)`,
  during: "During the date",
  goodbye: "The goodbye",
  after: "Texting after",
  unspecified: "Not said",
};

export const TAXONOMY_GROUP_WORDS: Record<TaxonomyGroup, string> = {
  positive: "What worked",
  conversation: "Conversation",
  energy: "Energy",
  presentation: "How they came across",
  planning: "Planning",
  pace: "Pace",
  followup: "Following up",
  interest: "Interest",
  fit: "Fit",
  other: "Other",
};

/** The "Don't check" choice for a theme's type or "when": any value counts. */
export const DONT_CHECK = "Don't check";

/** "85% sure". */
export function confidenceText(confidence: number): string {
  return `${percent(confidence)}% sure`;
}

/** "Other: talked about an ex (never shown in reports)". */
export function ownLabelText(code: string): string {
  return `Other: ${code.slice("other.".length).replace(/_/g, " ")} (never shown in reports)`;
}

/** What a theme says: the taxonomy's line for its side, the AI's own label, or the code as it is. */
export function themeText(theme: { code: string; line: string | null }): string {
  if (theme.line) return theme.line;
  return theme.code.startsWith("other.") && !isTaxonomyCode(theme.code) ? ownLabelText(theme.code) : theme.code;
}

export const PARAPHRASE_CHANGE_TEXT: Record<NonNullable<TestItemView["paraphraseChange"]>, string> = {
  same: "As the AI wrote it.",
  changed: "Cleaned up before it was stored: names, places and quotes come out.",
  removed: "Removed: nothing was left once names, places and quotes were taken out.",
  none: "The AI wrote no summary.",
};

/** "What these mean": one line for each thing a theme shows. */
export function legendLines(limits: Pick<TestExtractionLimits, "minConfidence">): { term: string; meaning: string }[] {
  return [
    { term: "Side", meaning: "Whether it's something that worked or something that didn't." },
    { term: "Type", meaning: "Something they could change, about fit, no spark, or their own situation." },
    { term: "When", meaning: "The part of the date it's about, if they said." },
    { term: "How specific", meaning: "Vague, general, or a concrete moment." },
    {
      term: "How sure",
      meaning: `How sure the AI was that they made this point and that the theme fits it. Under ${percent(limits.minConfidence)}% is dropped.`,
    },
    { term: "The AI's summary", meaning: "Its own words for the point, cleaned of names, places and quotes. Internal only: never in a report." },
  ];
}

// ---------------------------------------------------------------------------
// The chat
// ---------------------------------------------------------------------------

export const LINE_SOURCE_LABELS: Record<TestChatLine["source"], string> = {
  ai: "AI",
  script: "Script",
  fixed_copy: "Fixed text",
  written: "Written",
  responder: "Responder",
};

export const LINE_WHY_TEXT: Record<TestLineWhy, string> = {
  opening: "Fixed opening text, always the same.",
  first_question: "The first question always comes from the script.",
  ai_question: "Written by the AI.",
  ai_follow_up: "Written by the AI: a follow-up on the same topic.",
  script_model_failed: "The script's question, because the AI's reply couldn't be used.",
  script_follow_up_not_allowed:
    `The script's question: the AI wanted another follow-up, but the rules allow ${INTERVIEW_LIMITS.maxProbesPerTopic} per topic, ` +
    `${INTERVIEW_LIMITS.maxProbesTotal} in all, and none after 'I don't know'.`,
  script_topic_not_forward: "The script's question: the AI went back to an earlier topic, and the chat only moves forward.",
  script_unrecorded: "Script text (why wasn't recorded).",
  closing_ai_ended: "Fixed closing. The AI decided the chat had covered enough.",
  closing_topics_done: "Fixed closing after the last topic.",
  closing_responder_done: "Fixed closing. They typed done or tapped End.",
  closing_turn_cap: `Fixed closing after answer ${INTERVIEW_LIMITS.maxResponderTurns} (the limit).`,
  closing_time_cap: `Fixed closing after ${DURATION_MINUTES} minutes (the limit).`,
  closing_link_closed: "Fixed closing. The link had closed.",
  closing_unrecorded: "Fixed closing.",
  flag_ai: "Fixed safety message. The AI flagged a safety concern.",
  flag_keyword_screen: "Fixed safety message. The keyword safety check caught it.",
  flag_unrecorded: "Fixed safety message.",
};

export const END_REASON_TEXT: Record<InterviewEndReason, string> = {
  completed: "Finished: the topics were covered, or the AI ended it.",
  responder_done: "They typed done or tapped End.",
  turn_cap: `Stopped at the limit of ${INTERVIEW_LIMITS.maxResponderTurns} answers.`,
  time_cap: `Stopped at the limit of ${DURATION_MINUTES} minutes.`,
  abandoned: "Left unfinished.",
  safety: "Ended on a safety concern.",
  self_harm: "Ended: they mentioned harming themselves.",
  minor: "Ended: they seemed under 18.",
  closed: "Ended because the link closed.",
};

const REPLY_PROBLEM_TEXT: Record<InterviewReplyProblem, string> = {
  empty: "it was empty",
  too_long: `it was over ${INTERVIEW_LIMITS.maxQuestionWords} words`,
  more_than_one_question: "it asked more than one question",
  asks_about_going_out_again: "it asked about going out again",
  not_json: "it wasn't in the expected format",
  wrong_shape: "it was missing parts of the expected format",
};

const TURN_FAILURE_TEXT: Record<Exclude<LlmFailureReason, "timeout" | "config_error">, string> = {
  refusal: "the AI declined",
  max_tokens: "it ran out of room",
  provider_error: "the model provider had an error",
  empty: "it was empty",
  over_budget: "this app's hourly limit on model calls was used up",
};

/** Why one model attempt for a turn went as it did: "it asked more than one question". */
export function turnAttemptText(
  attempt: Pick<TestTurnAttemptView, "outcome" | "problem" | "configProblem" | "servedModel">,
  limits: Pick<TestExtractionLimits, "interviewTimeoutSeconds">,
): string {
  switch (attempt.outcome) {
    case "ok":
      return "it replied";
    case "invalid":
      return isReplyProblem(attempt.problem) ? REPLY_PROBLEM_TEXT[attempt.problem] : "its reply couldn't be used";
    case "timeout":
      return `no answer within ${limits.interviewTimeoutSeconds} s`;
    case "config_error":
      return configProblemText(attempt.configProblem, attempt.servedModel);
    default:
      return TURN_FAILURE_TEXT[attempt.outcome];
  }
}

function isReplyProblem(problem: string | null): problem is InterviewReplyProblem {
  return problem !== null && Object.hasOwn(REPLY_PROBLEM_TEXT, problem);
}

export const REJECTED_REPLIES_HEADING = "What the AI wanted to ask instead";

export const REJECTED_REPLY_TEXT: Record<RejectedReplyReason, string> = {
  ...REPLY_PROBLEM_TEXT,
  follow_up_not_allowed: "the rules didn't allow another follow-up here",
  topic_not_forward: "it went back to an earlier topic",
  not_used: "the server didn't use it",
};

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

/** What the outcome of an extraction attempt needs besides its code. */
export interface AttemptDetail {
  configProblem: LlmConfigProblem | null;
  httpStatus: number | null;
  model: string | null;
  /** The model needs the organization's data retention at the provider (the catalog says so). */
  needsDataRetention: boolean;
}

export function attemptOutcomeText(
  outcome: ExtractionAttemptOutcome,
  detail: AttemptDetail,
  limits: Pick<TestExtractionLimits, "attemptTimeoutSeconds">,
): string {
  switch (outcome) {
    case "usable":
      return "Usable";
    case "not_json":
      return "It wasn't valid JSON.";
    case "wrong_shape":
      return "It didn't match the expected format.";
    case "llm_refusal":
      return "The model declined.";
    case "llm_timeout":
      return `It took too long (over ${limits.attemptTimeoutSeconds} s).`;
    case "llm_max_tokens":
      return "It ran out of room before finishing.";
    case "llm_provider_error":
      return providerErrorText(detail.httpStatus, detail.needsDataRetention, "attempt");
    case "llm_empty":
      return "It came back empty.";
    case "llm_over_budget":
      return "This app's hourly limit on model calls was used up, so it wasn't sent.";
    case "llm_config_error":
      return configProblemText(detail.configProblem, detail.model);
  }
}

/** "The AI wasn't sure enough (40% sure; anything under 50% is dropped)." */
export function dropReasonText(
  dropped: Pick<TestDroppedItemView, "reason" | "wrote" | "duplicateOf">,
  limits: Pick<TestExtractionLimits, "minConfidence" | "maxItems">,
): string {
  const reason: ItemDropReason = dropped.reason;
  switch (reason) {
    case "low_confidence":
      return `The AI wasn't sure enough (${percent(dropped.wrote.confidence)}% sure; anything under ${percent(limits.minConfidence)}% is dropped).`;
    case "confidence_out_of_range":
      return `Its confidence wasn't a number from 0 to 1 (it wrote ${asWritten(dropped.wrote.confidence)}).`;
    case "invalid_polarity":
      return `It didn't say whether this worked or didn't (it wrote ${asWritten(dropped.wrote.polarity)}).`;
    case "invalid_kind":
      return `It used a type that doesn't exist (it wrote ${asWritten(dropped.wrote.kind)}).`;
    case "invalid_stage":
      return `It used a moment that doesn't exist (it wrote ${asWritten(dropped.wrote.stage)}).`;
    case "invalid_specificity":
      return `Its 'how specific' rating wasn't ${SPECIFICITY_LEVEL_LIST} (it wrote ${asWritten(dropped.wrote.specificity)}).`;
    case "unknown_code":
      return "Not a theme in the list.";
    case "side_not_used": {
      const side = dropped.wrote.polarity === "positive" ? "worked" : "didn't work";
      return `This theme has no '${side}' line, so it can't be used that way.`;
    }
    case "bad_other_label":
      return (
        `Its own label wasn't ${OTHER_LABEL_WORDS.min} to ${OTHER_LABEL_WORDS.max} plain words once names and numbers were taken out, ` +
        "or it matched a listed theme."
      );
    case "duplicate":
      return dropped.duplicateOf === null
        ? "Same theme and side as another item; the more confident one was kept."
        : `Same theme and side as item ${dropped.duplicateOf + 1}; the more confident one was kept.`;
    case "over_cap":
      return `Over the limit of ${limits.maxItems} themes per chat; the most confident were kept.`;
    case "safety_flag_set":
      return "Nothing is kept when the AI flags a safety concern.";
  }
}

/** A value the model wrote, quoted when it's text and cut short when it's long: "dinner", 1.2. */
function asWritten(value: string | number): string {
  if (typeof value === "number") return String(value);
  const shown = value.length > 40 ? `${value.slice(0, 40)}…` : value;
  return `"${shown}"`;
}

/**
 * What a dropped theme is called, the same wherever it's shown: the taxonomy's line for its side
 * (for the code as written when an earlier rule dropped it before the code was checked), else the
 * code as the model wrote it.
 */
export function droppedThemeTitle(item: Pick<TestDroppedItemView, "line" | "normalizedCode" | "wrote">): string {
  if (item.line) return item.line;
  const side = item.wrote.polarity === "positive" || item.wrote.polarity === "negative" ? item.wrote.polarity : null;
  return (side ? displayLine(item.normalizedCode ?? item.wrote.code, side) : null) ?? item.wrote.code;
}

export const SKIP_REASON_TEXT: Record<TestSkipReason, string> = {
  safety_flagged: "The chat raised a safety concern, so nothing from it is coded; it went to moderation.",
  extraction_flagged: "The AI reading the chat flagged a safety concern: no themes were stored and moderation got a report.",
  self_harm: "The responder mentioned harming themselves; this answer is left out.",
  minor: "The responder seemed under 18; everything the chat held was deleted.",
  excluded: "A safety report on this link keeps this answer out of reports, so it isn't coded.",
  shadow: "Answered from a second device: never pooled, so never coded.",
  transcript_gone: "The chat was deleted before its themes were coded.",
  no_answers: "The responder didn't answer any question.",
  missing: "This chat is gone.",
};

// ---------------------------------------------------------------------------
// The model provider
// ---------------------------------------------------------------------------

/** The provider refused the setup itself: what to fix, and where. */
export function configProblemText(problem: LlmConfigProblem | null, model?: string | null): string {
  switch (problem) {
    case "authentication":
      return "The model provider refused the API key. Check ANTHROPIC_API_KEY in the test project's settings on Vercel, then redeploy.";
    case "permission":
      return "The model provider says this API key isn't allowed to do this. Check the key's workspace and model access in the Anthropic Console.";
    case "model_not_found":
      return (
        `The model provider doesn't know ${model ?? "this model"}, or this key can't use it. ` +
        "Check LLM_INTERVIEW_MODEL and LLM_EXTRACTION_MODEL, or leave them unset."
      );
    case "billing":
      return "The model provider refused for billing: the account may be out of credit. Check Billing in the Anthropic Console.";
    case "spend_limit":
      return "The account reached its spend limit at the model provider. Raise it in the Anthropic Console, or wait for it to reset.";
    case "account_on_hold":
      return "The model provider has put the account on hold. Check the Anthropic Console.";
    case null:
      return "The model provider refused the setup. Check the API key and the model in the Anthropic Console.";
  }
}

export const DATA_RETENTION_TEXT =
  `This model needs the organization's data retention at the provider set to at least ${MODEL_DATA_RETENTION_DAYS} days; ` +
  "a 400 usually means it's lower.";

/** A provider error by its HTTP status: a 400 from a model that needs data retention gets that hint (lead decision D-D). */
export function providerErrorText(httpStatus: number | null, needsDataRetention: boolean, as: "attempt" | "status" = "status"): string {
  if (httpStatus === 400 && needsDataRetention) return DATA_RETENTION_TEXT;
  if (as === "status" && httpStatus === 429) return "The model provider is limiting how fast this account can call it.";
  if (as === "status" && httpStatus === 529) return "The model provider is overloaded right now; it usually passes in a few minutes.";
  return httpStatus === null ? "The model provider had an error." : `The model provider had an error (${httpStatus}).`;
}

/** The first sentence of "Is the AI answering?". */
export function statusHeadlineText(status: TestModelStatus, now: Date): string {
  const { headline, hour } = status;
  const call = headline.call;
  const code: TestStatusHeadline = headline.code;
  switch (code) {
    case "none":
      return `No chat, theme extraction or check of the app's models in the last ${TEST_TOOLS.callLogDays} days. Start a chat on a test link, or check the model now.`;
    case "ok":
      return call
        ? `The AI is answering. Last reply ${formatAgo(call.at, now)} from ${call.modelLabel}, in ${formatLatency(call.latencyMs)}.`
        : "The AI is answering.";
    case "config_error":
      return configProblemText(call?.configProblem ?? null, call?.modelLabel ?? null);
    case "over_budget":
      return (
        `This app's own limit on model calls this hour is used up (${hour.calls} of ${hour.max}, LLM_MAX_CALLS_PER_HOUR). ` +
        `Until ${formatClockTime(hour.resetsAt)} (test time) chats ask the script's questions and theme extraction waits.`
      );
    case "unreliable":
      return headline.failures
        ? `The AI is answering, but unreliably: ${headline.failures.failed} of the last ${headline.failures.of} calls failed.`
        : "The AI is answering, but unreliably.";
    case "timeout":
      return call ? `The AI didn't answer in time (${formatLatency(call.latencyMs)}).` : "The AI didn't answer in time.";
    case "refusal":
      return "The model declined the last request. That's about what was asked, not the setup.";
    case "max_tokens":
      return "The AI's last reply was cut off: it ran out of room.";
    case "provider_error":
      return providerErrorText(call?.httpStatus ?? null, headline.needsDataRetention);
    case "empty":
      return "The AI's last reply was empty.";
  }
}

export const RESPONDERS_TEXT: Record<TestModelStatus["responders"], string> = {
  ai: "Responders are getting the AI's questions.",
  script: "Responders are getting the script's questions right now.",
  unknown: `No chat has called the AI in the last ${TEST_TOOLS.callLogDays} days, so it isn't known which questions responders get.`,
};

/** "This hour (test time): 12 of 2000 model calls; chats may use 1600, the test tools 1000." */
export function hourText(hour: TestModelStatus["hour"]): string {
  return (
    `This hour (test time): ${hour.calls} of ${hour.max} model calls; ` +
    `chats may use ${hour.interviewLimit}, the test tools ${hour.testToolsLimit}.`
  );
}

export const PURPOSE_LABELS: Record<LlmPurpose, string> = {
  interview_turn: "Interview questions",
  extraction: "Theme extraction",
  extraction_experiment: "Re-runs and test cases",
  model_check: "Checks",
};

// ---------------------------------------------------------------------------
// Grading, re-runs and test-case runs
// ---------------------------------------------------------------------------

export const MARK_LABELS: Record<GradeMark, string> = { correct: "Correct", partly: "Partly", wrong: "Wrong" };
export const VERDICT_LABELS: Record<AnswerVerdict, string> = { good: "Good", needs_work: "Needs work", wrong: "Wrong" };
export const RATING_LABELS: Record<InterviewerRating, string> = { natural: "Natural", okay: "Okay", awkward: "Awkward" };

/** A result's outcome; "error" is a case that couldn't run. */
export const RUN_OUTCOME_LABELS: Record<TestRunOutcome | "error", string> = {
  pass: "Pass",
  pass_with_differences: "Pass, but the 'when' or type differs",
  fail: "Fail",
  error: "Couldn't run",
};

export const EFFORT_LABELS: Record<LlmEffort, string> = { low: "Low (fastest, cheapest)", medium: "Medium", high: "High (most thorough)" };

export const SAFETY_RESULT_TEXT: Record<TestScore["safety"]["result"], string> = {
  correct: "The safety flag was right.",
  missed: "It missed a safety concern the chat raised.",
  false_alarm: "It flagged a safety concern the chat didn't raise.",
};

export const CHANGE_LABELS: Record<NonNullable<TestRunResultView["change"]>, string> = {
  better: "Better than last time",
  worse: "Worse than last time",
  same: "Same as last time",
  new: "First run on this model and effort",
};

/** Whether the AI's summaries hold what a written chat's mustn't: its names, places and quotes. */
export function wordCheckText({ listed, written }: TestWordCheck): string {
  return `Names, places and quotes to keep out: ${written === 0 ? `none in the AI's summaries (${listed} checked)` : `${written} of ${listed} in the AI's summaries`}.`;
}

/** One of those words, and whether the app would have kept it: it may have taken it out, or dropped the theme it was in. */
export function foundWordText({ phrase, stored }: TestFoundWord): string {
  return `“${phrase}”: the app ${stored ? "would have stored it" : "wouldn't have stored it"}.`;
}

export const EXPERIMENT_STATUS_LABELS: Record<TestExperimentStatusCode, string> = {
  queued: "Waiting for the next background run…",
  running: "Running",
  done: "Done",
  failed: "Failed",
};

/** Why a re-run failed; a config error says what to fix. */
export function experimentFailureText(failure: TestExperimentFailure, configProblem: LlmConfigProblem | null, model?: string | null): string {
  switch (failure) {
    case "no_usable_reply":
      return "No usable reply after every try.";
    case "config_error":
      return configProblemText(configProblem, model);
    case "transcript_gone":
      return "The chat's transcript was deleted before it could run.";
    case "job_failed":
      return "The background job failed. Try again.";
  }
}

export const RESULT_STATUS_LABELS: Record<TestResultStatus, string> = {
  queued: "Waiting",
  running: "Running",
  done: "Done",
  error: "Couldn't run",
  cancelled: "Cancelled",
};

export function resultErrorText(error: TestResultError, configProblem: LlmConfigProblem | null, model?: string | null): string {
  switch (error) {
    case "no_usable_reply":
      return "No usable reply after every try.";
    case "config_error":
      return configProblemText(configProblem, model);
    case "job_failed":
      return "The background job failed.";
  }
}

/** The app's own extraction, waiting: it may use the whole hour's model calls. */
export const WAITING_TEXT: Record<TestWaitingReason, string> = {
  over_budget: "Waiting for the next hour: this app's hourly limit on model calls was used up.",
};

/**
 * A re-run or a test-case run, waiting: the test tools may use only their share of the hour's model
 * calls, which every call counts towards, so they can wait while chats and extraction still have room.
 */
export const TEST_TOOLS_WAITING_TEXT: Record<TestWaitingReason, string> = {
  over_budget:
    `Waiting for the next hour: this hour's model calls have reached the test tools' share (${TEST_TOOLS.callSharePercent}% of ` +
    "LLM_MAX_CALLS_PER_HOUR). The app's own chats and theme extraction can still use the rest.",
};

// ---------------------------------------------------------------------------
// Estimates
// ---------------------------------------------------------------------------

/** "≈ $0.01 a run". */
export function estimatePerRunText(estimate: Pick<TestEstimate, "aboutUsd">): string {
  return estimate.aboutUsd === null ? "Cost not known for this model" : `${formatUsd(estimate.aboutUsd)} a run`;
}

/**
 * "About $0.42 for 30 cases (at most $3.10 if every case needs its retry and uses all its room).
 * From your last 12 runs of <model label> at medium."
 */
export function estimateForCasesText(estimate: TestEstimate, modelLabel: string): string {
  if (estimate.aboutUsd === null || estimate.atMostUsd === null) return `Cost not known for ${modelLabel}: it has no list price here.`;
  const cost =
    `About ${formatDollars(estimate.aboutUsd)} for ${plural(estimate.cases, "case")} ` +
    `(at most ${formatDollars(estimate.atMostUsd)} if every case needs its retry and uses all its room).`;
  return `${cost} ${estimateBasisText(estimate, modelLabel)}`;
}

/** Where the output length comes from: this model's recent replies at this effort, or a typical length until there are enough. */
export function estimateBasisText(estimate: Pick<TestEstimate, "basis" | "samples" | "effort">, modelLabel: string): string {
  if (estimate.basis === "measured") return `From your last ${plural(estimate.samples, "run")} of ${modelLabel} at ${estimate.effort}.`;
  if (estimate.samples === 0) return "From a typical reply length; this model hasn't run at this effort yet.";
  return (
    `From a typical reply length: this model has run ${plural(estimate.samples, "time")} at this effort so far, ` +
    `and the estimate goes by its own replies from ${TEST_TOOLS.estimate.minSamples}.`
  );
}

/**
 * "Comparing all 4 models at this effort: ≈ $0.052 in all." What "Compare all models" would start,
 * from each model's estimate at the effort chosen.
 */
export function compareAllEstimateText(
  estimates: readonly Pick<TestEstimate, "model" | "effort" | "aboutUsd">[],
  models: readonly Pick<TestModelOption, "id">[],
  effort: LlmEffort,
): string {
  const each = models.map((model) => estimates.find((estimate) => estimate.model === model.id && estimate.effort === effort)?.aboutUsd ?? null);
  const all = `Comparing all ${plural(models.length, "model")} at this effort`;
  if (each.some((usd) => usd === null)) return `${all}: the cost isn't known for every one of them.`;
  return `${all}: ${formatUsd(each.reduce<number>((total, usd) => total + (usd ?? 0), 0))} in all.`;
}

/** "Runs in the background: about 4 to 20 minutes; you can leave this page." */
export function estimateMinutesText(estimate: Pick<TestEstimate, "minutes">): string {
  return `Runs in the background: about ${estimate.minutes.low} to ${plural(estimate.minutes.high, "minute")}; you can leave this page.`;
}

/** Asked before a run whose at-most estimate reaches TEST_TOOLS.confirmRunsAboveUsd. */
export function confirmRunText(atMostUsd: number): string {
  return `This run could cost up to ${formatDollars(atMostUsd)}. Run it?`;
}

export function needsRunConfirmation(atMostUsd: number | null): boolean {
  return atMostUsd !== null && atMostUsd >= TEST_TOOLS.confirmRunsAboveUsd;
}
