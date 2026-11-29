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
export type ResponderContext = "single_date" | "ended_after_dates";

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
