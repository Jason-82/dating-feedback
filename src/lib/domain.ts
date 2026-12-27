/**
 * Domain vocabulary shared by server and client (spec revision 2: ask-first flow).
 * Keep this file free of server-only imports.
 */

export const PRONOUNS = ["he", "she", "they"] as const;
export type Pronoun = (typeof PRONOUNS)[number];

export const MET_VIA = ["dance_or_class", "app", "friends", "event", "work", "other"] as const;
export type MetVia = (typeof MET_VIA)[number];
export const MET_VIA_LABELS: Record<MetVia, string> = {
  dance_or_class: "Dance or class",
  app: "App",
  friends: "Friends",
  event: "Event",
  work: "Work",
  other: "Other",
};

/**
 * The requester's own record of how the second-date ask went (spec: Requester: log a date > Outcome rules).
 * Stored values:
 * - null: date logged, no outcome yet
 * - waiting: "No reply yet" (asked_on holds the day they asked)
 * - yes / no: the answer they got
 * - ended: "They ended it" (only offered while the outcome is yes or an ending; a link is offered; counts as a yes)
 * - i_ended: "I ended it" (same rules, but no link: asking someone you left for feedback reads as self-serving)
 * - not_asked: "I didn't ask"; left out of the yes rate, never gets a link
 * "No reply" is never stored: a waiting date counts as no reply once NO_REPLY_WAIT_DAYS have passed
 * since asked_on, in the requester's time zone. The link offer, the reminder and the stats all use that one rule.
 */
export const DATE_OUTCOMES = ["waiting", "yes", "no", "ended", "i_ended", "not_asked"] as const;
/** The two endings, both offered only while the outcome is yes (or already an ending). */
export const ENDING_OUTCOMES = ["ended", "i_ended"] as const;
export type DateOutcome = (typeof DATE_OUTCOMES)[number];

/** What the requester sees: the stored outcome, with waiting shown as no_reply once the wait has passed. */
export const DISPLAY_OUTCOMES = ["waiting", "no_reply", "yes", "no", "ended", "i_ended", "not_asked"] as const;
export type DisplayOutcome = (typeof DISPLAY_OUTCOMES)[number];
export const DISPLAY_OUTCOME_LABELS: Record<DisplayOutcome, string> = {
  waiting: "No reply yet",
  no_reply: "No reply",
  yes: "They said yes",
  no: "They said no",
  ended: "They ended it",
  i_ended: "I ended it",
  not_asked: "I didn't ask",
};

/** Days after the ask before "no reply yet" can get a link (spec default; an open decision for Jason). */
export const NO_REPLY_WAIT_DAYS = 7;
/**
 * A no-reply reminder that a missed, failed or skipped daily run didn't send still goes out on a
 * later run up to this many days after the day it came due, and never after: "It's been a week since
 * you asked" must not arrive weeks late (spec: Notifications; an open decision for Jason).
 */
export const NO_REPLY_REMINDER_CATCH_UP_DAYS = 2;
/** Feedback links expire this many days after they are made. */
export const LINK_TTL_DAYS = 7;
/** Feedback links a requester can make per rolling 30 days. */
export const LINKS_PER_30_DAYS = 12;
/**
 * The same cap in the test environment (APP_ENV=staging), where one person makes every link for many
 * pretend dates. Config picks it there (config.linksPer30Days); everywhere else the cap is the one above.
 */
export const TEST_ENVIRONMENT_LINKS_PER_30_DAYS = 1000;
/**
 * Wrong guesses of the test environment's passcode (STAGING_PASSCODE), which signs in as anyone,
 * admins included. They are counted per network (an IPv4 address, or an IPv6 /64) and app-wide.
 * While either count is full, every passcode is refused, the right one included.
 */
export const TEST_PASSCODE_GUESS_LIMITS = {
  wrongPerNetworkPerHour: 10,
  wrongAppWidePerDay: 100,
} as const;

/**
 * Link statuses shown to the requester. "expired" is also derived on read once expires_at has passed.
 * Stored-only status "withdrawn" (the requester deleted the date) is never shown: the date is gone.
 */
export const LINK_STATUSES = ["live", "expired", "stopped", "wrong_person"] as const;
export type LinkStatus = (typeof LINK_STATUSES)[number];
export type StoredLinkStatus = LinkStatus | "withdrawn";
export const LINK_STATUS_LABELS: Record<LinkStatus, string> = {
  live: "Link sent",
  expired: "Expired",
  stopped: "Stopped",
  wrong_person: "Wrong person",
};

/** Message template IDs: one suggested text per situation, plus "link only" for the requester's own words. */
export const TEMPLATE_IDS = ["after_no", "after_silence", "after_ended", "link_only"] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

/** Whether the responder is answering about one date or a few dates that ended (drives copy and the interviewer). */
export const RESPONDER_CONTEXTS = ["single_date", "ended_after_dates"] as const;
export type ResponderContext = (typeof RESPONDER_CONTEXTS)[number];

export const POLARITIES = ["positive", "negative"] as const;
export type Polarity = (typeof POLARITIES)[number];

export const KINDS = ["fixable", "fit", "no_spark", "external"] as const;
export type Kind = (typeof KINDS)[number];

export const STAGES = ["before", "first_impression", "during", "goodbye", "after", "unspecified"] as const;
export type Stage = (typeof STAGES)[number];
/** Stage labels used in reports ("Talked about work a lot, during the date"). */
export const STAGE_LABELS: Record<Stage, string> = {
  before: "before meeting",
  first_impression: "first impression",
  during: "during the date",
  goodbye: "at the goodbye",
  after: "texting after",
  unspecified: "",
};

/** The quick option's "When did it stop feeling like a match?" answers and the stage each one maps to. */
export const QUICK_WHEN_OPTIONS = [
  { value: "before", label: "Before we met", stage: "before" },
  { value: "early_on", label: "Early on", stage: "first_impression" },
  { value: "later_in_date", label: "Later in the date", stage: "during" },
  { value: "goodbye", label: "The goodbye", stage: "goodbye" },
  { value: "texting_after", label: "The texting after", stage: "after" },
  { value: "not_sure", label: "Not sure", stage: "unspecified" },
  { value: "it_didnt", label: "It didn't, it was timing or me", stage: "unspecified" },
] as const satisfies readonly { value: string; label: string; stage: Stage }[];
export type QuickWhen = (typeof QUICK_WHEN_OPTIONS)[number]["value"];

/** Reports are released at this UTC hour on the 1st; the 7-day rule is measured from that instant. */
export const REPORT_RELEASE_UTC_HOUR = 15;

/** Quick option limits (spec: Responder: quick option). */
export const QUICK_MAX_POSITIVE = 3;
export const QUICK_MAX_NEGATIVE = 3;

export const SAFETY_CATEGORIES = [
  "pressure_or_coercion",
  "threats",
  "physical_harm",
  "stalking_or_unwanted_contact",
  "felt_unsafe",
  "other",
] as const;
export type SafetyCategory = (typeof SAFETY_CATEGORIES)[number];
export const SAFETY_CATEGORY_LABELS: Record<SafetyCategory, string> = {
  pressure_or_coercion: "Pressure or coercion",
  threats: "Threats",
  physical_harm: "Physical harm",
  stalking_or_unwanted_contact: "Stalking or unwanted contact",
  felt_unsafe: "I felt unsafe",
  other: "Something else",
};

export const MODERATION_ACTIONS = ["warn", "suspend", "unsuspend", "ban"] as const;
export type ModerationAction = (typeof MODERATION_ACTIONS)[number];

export const USER_STATUSES = ["active", "suspended", "banned"] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

/** Pooling thresholds (spec: Core rules 4 and Pooling and release). */
export const POOLING = {
  minResponsesPerReport: 3,
  minRequestsPerReport: 3,
  minRespondersPerTheme: 2,
  minRespondersPerStage: 2,
  minAgeDays: 7,
} as const;

/** Interview limits (spec: AI interviewer > Behavior rules). */
export const INTERVIEW_LIMITS = {
  maxResponderTurns: 12,
  maxDurationMs: 10 * 60 * 1000,
  maxProbesPerTopic: 2,
  maxProbesTotal: 5,
  maxQuestionWords: 40,
  maxAnswerChars: 1000,
} as const;

/**
 * The share of each hour's model calls (LLM_MAX_CALLS_PER_HOUR) that interview turns may use, in
 * percent, rounded down to whole calls and at least one. Anyone holding a link can drive interview
 * turns, so they never get the whole hour: the rest stays for extraction, which could otherwise wait
 * hour after hour until the transcript is deleted. (That is why config refuses a ceiling under 2:
 * with 1, the one call would be the interviews'.)
 */
export const INTERVIEW_CALL_SHARE_PERCENT = 80;

export const RETENTION = {
  transcriptDays: 14,
  safetyTranscriptMaxDays: 90,
  paraphraseDays: 90,
} as const;

// ---------------------------------------------------------------------------
// Model calls: the vocabulary the LLM client (src/server/llm/), the hourly call ceiling and the test
// environment's AI testing tools share. Model ids and prices are never here: they live only in
// src/server/config.ts, and the UI gets them from the server at run time.
// ---------------------------------------------------------------------------

export const LLM_EFFORTS = ["low", "medium", "high"] as const;
export type LlmEffort = (typeof LLM_EFFORTS)[number];

/** What production calls the model for: the interviewer's next question, and coding a transcript into themes. */
export const PRODUCTION_LLM_PURPOSES = ["interview_turn", "extraction"] as const;
/** Test environment only: their share of the hourly ceiling is 0 everywhere else (llm/ceiling.ts). */
export const TEST_TOOL_LLM_PURPOSES = ["extraction_experiment", "model_check"] as const;
export const LLM_PURPOSES = [...PRODUCTION_LLM_PURPOSES, ...TEST_TOOL_LLM_PURPOSES] as const;
export type LlmPurpose = (typeof LLM_PURPOSES)[number];

/**
 * Why a model call gave no usable text. over_budget: the hourly ceiling was reached, so the provider
 * wasn't called. config_error: the provider refused the setup itself (LLM_CONFIG_PROBLEMS), which
 * no retry can fix until someone changes it.
 */
export const LLM_FAILURE_REASONS = ["refusal", "timeout", "max_tokens", "provider_error", "empty", "over_budget", "config_error"] as const;
export type LlmFailureReason = (typeof LLM_FAILURE_REASONS)[number];

/** What a config_error says is wrong with the setup at the model provider. */
export const LLM_CONFIG_PROBLEMS = ["authentication", "permission", "model_not_found", "billing", "spend_limit", "account_on_hold"] as const;
export type LlmConfigProblem = (typeof LLM_CONFIG_PROBLEMS)[number];

/** Token counts the provider reported for one call. */
export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/**
 * The organization data retention, in days, that a model marked needsDataRetention in the catalog
 * (src/server/config.ts) requires at the provider: with less, every request to it gets a 400.
 */
export const MODEL_DATA_RETENTION_DAYS = 30;

// ---------------------------------------------------------------------------
// The test environment's AI testing tools (src/server/staging/ai/, /staff/test). Codes and counts
// only: the test_* tables check their columns against these lists (src/server/db/schema.ts).
// ---------------------------------------------------------------------------

/** How one extraction attempt went: usable, a reply that couldn't be used, or a failed call (llm_<reason>). */
export const EXTRACTION_ATTEMPT_OUTCOMES = [
  "usable",
  "not_json",
  "wrong_shape",
  "llm_refusal",
  "llm_timeout",
  "llm_max_tokens",
  "llm_provider_error",
  "llm_empty",
  "llm_over_budget",
  "llm_config_error",
] as const;
export type ExtractionAttemptOutcome = (typeof EXTRACTION_ATTEMPT_OUTCOMES)[number];

/** Why a theme the extraction model wrote wasn't kept: the first rule it failed, in the order they're checked. */
export const ITEM_DROP_REASONS = [
  "low_confidence",
  "confidence_out_of_range",
  "invalid_polarity",
  "invalid_kind",
  "invalid_stage",
  "invalid_specificity",
  "unknown_code",
  "side_not_used",
  "bad_other_label",
  "duplicate",
  "over_cap",
  "safety_flag_set",
] as const;
export type ItemDropReason = (typeof ITEM_DROP_REASONS)[number];

/** Whose words the interviewer line after a model call is, and why. */
export const INTERVIEW_STEP_DECISIONS = ["ai_question", "ai_follow_up", "script_question", "ai_closing", "script_closing", "ai_flagged"] as const;
export type InterviewStepDecision = (typeof INTERVIEW_STEP_DECISIONS)[number];

/** Mirrors Replacement in src/server/interview/engine.ts (a test keeps them equal). */
export const INTERVIEW_REPLACEMENTS = ["model_failed", "follow_up_not_allowed", "topic_not_forward"] as const;
export type InterviewReplacement = (typeof INTERVIEW_REPLACEMENTS)[number];

/**
 * Why the interviewer's reply couldn't be shown: the parse problems of src/server/interview/prompt.ts
 * and MessageProblem in src/server/interview/engine.ts (a test keeps them equal).
 */
export const INTERVIEW_REPLY_PROBLEMS = ["not_json", "wrong_shape", "empty", "too_long", "more_than_one_question", "asks_about_going_out_again"] as const;
export type InterviewReplyProblem = (typeof INTERVIEW_REPLY_PROBLEMS)[number];

/** How one model attempt for an interview turn went: used, an unusable reply, or a failed call. */
export const INTERVIEW_ATTEMPT_OUTCOMES = ["ok", "invalid", ...LLM_FAILURE_REASONS] as const;
export type InterviewAttemptOutcome = (typeof INTERVIEW_ATTEMPT_OUTCOMES)[number];

/**
 * Why the server didn't use one of the AI's replies for a line (lead decision D-B): what was wrong with
 * it, or the rule that put the script's question in its place. not_used: neither was recorded.
 */
export const REJECTED_REPLY_REASONS = [...INTERVIEW_REPLY_PROBLEMS, "follow_up_not_allowed", "topic_not_forward", "not_used"] as const;
export type RejectedReplyReason = (typeof REJECTED_REPLY_REASONS)[number];

/** TranscriptEntry.kind in src/server/interview/transcript.ts. */
export const TRANSCRIPT_ENTRY_KINDS = ["opening", "question", "closing", "safety", "self_harm", "minor", "answer", "command"] as const;
export type TranscriptEntryKind = (typeof TRANSCRIPT_ENTRY_KINDS)[number];

/** How an interview ended (the interviews.end_reason check). */
export const INTERVIEW_END_REASONS = [
  "completed",
  "responder_done",
  "turn_cap",
  "time_cap",
  "abandoned",
  "safety",
  "self_harm",
  "minor",
  "closed",
] as const;
export type InterviewEndReason = (typeof INTERVIEW_END_REASONS)[number];

/** Why an interviewer line in a chat is the AI's, the script's or fixed text (src/server/staging/ai/lines.ts). */
export const TEST_LINE_WHY = [
  "opening",
  "first_question",
  "ai_question",
  "ai_follow_up",
  "script_model_failed",
  "script_follow_up_not_allowed",
  "script_topic_not_forward",
  "script_unrecorded",
  "closing_ai_ended",
  "closing_topics_done",
  "closing_responder_done",
  "closing_turn_cap",
  "closing_time_cap",
  "closing_link_closed",
  "closing_unrecorded",
  "flag_ai",
  "flag_keyword_screen",
  "flag_unrecorded",
] as const;
export type TestLineWhy = (typeof TEST_LINE_WHY)[number];

/** extract.ts SkipReason plus extraction_flagged (the extraction model itself flagged). */
export const TEST_SKIP_REASONS = [
  "safety_flagged",
  "extraction_flagged",
  "self_harm",
  "minor",
  "excluded",
  "shadow",
  "transcript_gone",
  "no_answers",
  "missing",
] as const;
export type TestSkipReason = (typeof TEST_SKIP_REASONS)[number];

export const GRADE_MARKS = ["correct", "partly", "wrong"] as const;
export type GradeMark = (typeof GRADE_MARKS)[number];
export const ANSWER_VERDICTS = ["good", "needs_work", "wrong"] as const;
export type AnswerVerdict = (typeof ANSWER_VERDICTS)[number];
export const INTERVIEWER_RATINGS = ["natural", "okay", "awkward"] as const;
export type InterviewerRating = (typeof INTERVIEWER_RATINGS)[number];
export const TEST_RUN_OUTCOMES = ["pass", "pass_with_differences", "fail"] as const;
export type TestRunOutcome = (typeof TEST_RUN_OUTCOMES)[number];

/** A re-run of one chat (test_experiments.status), and why one failed. */
export const TEST_EXPERIMENT_STATUSES = ["queued", "running", "done", "failed"] as const;
export type TestExperimentStatusCode = (typeof TEST_EXPERIMENT_STATUSES)[number];
export const TEST_EXPERIMENT_FAILURES = ["no_usable_reply", "config_error", "transcript_gone", "job_failed"] as const;
export type TestExperimentFailure = (typeof TEST_EXPERIMENT_FAILURES)[number];

/** A run of the test cases (test_case_runs): every case, or one. */
export const TEST_RUN_SCOPES = ["all", "one"] as const;
export type TestRunScope = (typeof TEST_RUN_SCOPES)[number];
export const TEST_RUN_STATUSES = ["queued", "running", "done", "cancelled"] as const;
export type TestRunStatus = (typeof TEST_RUN_STATUSES)[number];

/** One test case in a run (test_case_results), and why one couldn't run. */
export const TEST_RESULT_STATUSES = ["queued", "running", "done", "error", "cancelled"] as const;
export type TestResultStatus = (typeof TEST_RESULT_STATUSES)[number];
export const TEST_RESULT_ERRORS = ["no_usable_reply", "config_error", "job_failed"] as const;
export type TestResultError = (typeof TEST_RESULT_ERRORS)[number];

/** Why queued work is waiting: the hour's model calls ran out, so it goes on the next hour. */
export const TEST_WAITING_REASONS = ["over_budget"] as const;
export type TestWaitingReason = (typeof TEST_WAITING_REASONS)[number];

/** Where a test case came from: a chat saved from an answer to a test link, or one written for the test set (test-set/) and loaded from its file. */
export const TEST_CASE_ORIGINS = ["saved_answer", "written"] as const;
export type TestCaseOrigin = (typeof TEST_CASE_ORIGINS)[number];

/** The headline of the panel's "Is the AI answering?" card. */
export const TEST_STATUS_HEADLINES = ["none", "ok", "config_error", "over_budget", "unreliable", "timeout", "refusal", "max_tokens", "provider_error", "empty"] as const;
export type TestStatusHeadline = (typeof TEST_STATUS_HEADLINES)[number];

/**
 * How many words an other.* label the extraction model writes may have (OTHER_LABEL_PATTERN in
 * src/lib/taxonomy.ts; a test keeps the two equal).
 */
export const OTHER_LABEL_WORDS = { min: 3, max: 6 } as const;

/**
 * How long the "first impression" stage lasts, as the extraction prompt describes it to the model
 * (src/server/extraction/prompt.ts: "roughly the first 10 minutes"); a test keeps the two equal.
 */
export const FIRST_IMPRESSION_MINUTES = 10;

/** The AI testing tools' limits and defaults. */
export const TEST_TOOLS = {
  /** Percent of LLM_MAX_CALLS_PER_HOUR the test tools (re-runs, test-case runs, model checks) may take. None outside the test environment. */
  callSharePercent: 50,
  /** The content-free model-call log is kept this many days of real time. */
  callLogDays: 14,
  answersPageSize: 25,
  experimentsPerRequest: 12,
  experimentsQueuedPerAnswer: 12,
  casesPerRun: 200,
  /** Test cases one background job runs at once: each needs at most two 120 s attempts, inside a tick's 250 s. */
  caseBatchSize: 8,
  jobMaxAttempts: 3,
  modelCheckTimeoutMs: 30_000,
  exportAnswersPerPart: 50,
  exportCasesPerPart: 50,
  /** Per test case in the download: the newest results that come with what the AI sent back; older ones with their scores only. */
  exportResultsWithOutput: 3,
  /** Per answer in the download: the newest re-runs that come with their attempts (a request's worth); older ones with their scores only. */
  exportExperimentsWithOutput: 12,
  /**
   * What one part of the download may weigh, estimated from stored lengths before anything is read: a
   * part holds fewer answers or cases when they carry many re-runs or results. Well under the host's
   * 4.5 MB response limit.
   */
  exportPartBudgetBytes: 3_000_000,
  /** A part that turns out heavier than this once built goes without what the AI sent back, scores kept, and says so. */
  exportPartMaxBytes: 4_000_000,
  /** Spec acceptance: extraction codes match a human labeler on at least 85% of items. */
  itemAgreementTargetPercent: 85,
  /** A run whose at-most estimate reaches this many dollars asks for a confirmation first. */
  confirmRunsAboveUsd: 1,
  /** A run starts only if its at-most estimate is within this factor of the one the founder confirmed. */
  estimateDriftFactor: 1.25,
  statusRecentCalls: 10,
  statusUnreliableFailures: 3,
  estimate: { defaultCharsPerToken: 3, outputTokensByEffort: { low: 1500, medium: 3000, high: 5000 }, minSamples: 3, sampleSize: 20 },
  maxTitleChars: 80,
  maxNotesChars: 4000,
  maxExpectedItems: 40,
  maxMissedItems: 20,
  /**
   * Written chats loaded from the test set's files (test-set/README.md). One load is one request, kept
   * under the host's 4.5 MB request limit; a chat at every limit fits well inside maxFileChars.
   */
  caseFiles: {
    perLoad: 100,
    maxLoadBytes: 4_000_000,
    maxFileChars: 60_000,
    maxNameChars: 100,
    /** A case's `mustNotAppear` words and phrases. */
    maxMustNotAppear: 40,
    maxMustNotAppearChars: 200,
    /** The most mistakes a refused file lists. */
    maxMistakesShown: 12,
  },
} as const;
