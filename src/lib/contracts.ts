import { z } from "zod";
import {
  ANSWER_VERDICTS,
  DATE_OUTCOMES,
  DISPLAY_OUTCOMES,
  EXTRACTION_ATTEMPT_OUTCOMES,
  GRADE_MARKS,
  INTERVIEW_ATTEMPT_OUTCOMES,
  INTERVIEW_END_REASONS,
  INTERVIEWER_RATINGS,
  ITEM_DROP_REASONS,
  KINDS,
  LINK_STATUSES,
  LLM_CONFIG_PROBLEMS,
  LLM_EFFORTS,
  LLM_FAILURE_REASONS,
  LLM_PURPOSES,
  MET_VIA,
  MODERATION_ACTIONS,
  POLARITIES,
  PRONOUNS,
  QUICK_MAX_NEGATIVE,
  QUICK_MAX_POSITIVE,
  QUICK_WHEN_OPTIONS,
  REJECTED_REPLY_REASONS,
  RESPONDER_CONTEXTS,
  SAFETY_CATEGORIES,
  STAGES,
  TEMPLATE_IDS,
  TEST_CASE_ORIGINS,
  TEST_EXPERIMENT_FAILURES,
  TEST_EXPERIMENT_STATUSES,
  TEST_LINE_WHY,
  TEST_RESULT_ERRORS,
  TEST_RESULT_STATUSES,
  TEST_RUN_OUTCOMES,
  TEST_RUN_SCOPES,
  TEST_RUN_STATUSES,
  TEST_SKIP_REASONS,
  TEST_STATUS_HEADLINES,
  TEST_TOOLS,
  TEST_WAITING_REASONS,
  TRANSCRIPT_ENTRY_KINDS,
  USER_STATUSES,
  INTERVIEW_LIMITS,
} from "./domain";

/**
 * API contracts: zod schemas for every request body and response shape. Route handlers validate
 * input with these; the UI imports the inferred types. One file so both sides change together.
 *
 * Privacy (CLAUDE.md invariants 1 and 2): no requester-facing shape below may carry responder
 * content, per-response data, or whether a link was opened or answered.
 */

const isoDate = z.iso.date(); // YYYY-MM-DD
const isoDateTime = z.iso.datetime({ offset: true });
const label = z.string().trim().min(1).max(60);
const firstName = z.string().trim().min(1).max(40);

// ---------------------------------------------------------------------------
// Requester: dates and feedback links
// ---------------------------------------------------------------------------

export const CreateDateBody = z.object({
  label,
  dateOfDate: isoDate,
  metVia: z.enum(MET_VIA),
  /** Optional: the outcome can be logged with the date or later. */
  outcome: z.enum(DATE_OUTCOMES).nullable().optional(),
  /** The day they asked; required with outcome "waiting" (defaults to today on the client). */
  askedOn: isoDate.nullable().optional(),
});
export type CreateDateBody = z.infer<typeof CreateDateBody>;

/** dateOfDate and metVia can change only until the date has a link. An outcome can be changed, not cleared. */
export const UpdateDateBody = z
  .object({
    label: label.optional(),
    dateOfDate: isoDate.optional(),
    metVia: z.enum(MET_VIA).optional(),
    outcome: z.enum(DATE_OUTCOMES).optional(),
    askedOn: isoDate.optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { message: "Nothing to update" });
export type UpdateDateBody = z.infer<typeof UpdateDateBody>;

export const CreateLinkBody = z.object({ templateId: z.enum(TEMPLATE_IDS) });
export type CreateLinkBody = z.infer<typeof CreateLinkBody>;

export const LinkOfferReason = z.enum(["outcome_no", "outcome_ended", "no_reply"]);

export const DateSummary = z.object({
  id: z.uuid(),
  label: z.string(),
  dateOfDate: isoDate,
  metVia: z.enum(MET_VIA),
  outcome: z.enum(DATE_OUTCOMES).nullable(),
  /** The stored outcome as shown: waiting becomes no_reply once the 7-day wait has passed. */
  displayOutcome: z.enum(DISPLAY_OUTCOMES).nullable(),
  askedOn: isoDate.nullable(),
  outcomeAt: isoDateTime.nullable(),
  createdAt: isoDateTime,
  /** Whether the app offers a feedback link now, and if not yet, from which day. */
  linkOffer: z.object({
    available: z.boolean(),
    reason: LinkOfferReason.nullable(),
    /** For "No reply yet": the day the link becomes available (asked_on + 7 days). */
    availableOn: isoDate.nullable(),
    suggestedTemplateId: z.enum(TEMPLATE_IDS).nullable(),
  }),
  /** The link, if one was made. Status only: never whether it was opened or answered. */
  link: z
    .object({
      status: z.enum(LINK_STATUSES),
      createdAt: isoDateTime,
      expiresAt: isoDateTime,
      templateId: z.enum(TEMPLATE_IDS),
      /** What the link was made for (fixed at creation), for "Preview what they'll see". */
      context: z.enum(["single_date", "ended_after_dates"]),
    })
    .nullable(),
});
export type DateSummary = z.infer<typeof DateSummary>;

export const DateResponse = z.object({ date: DateSummary });
export const DateListResponse = z.object({ dates: z.array(DateSummary) });

/** Returned once, when the link is made. The URL contains the raw token, which is never stored or shown again. */
export const CreateLinkResponse = z.object({
  date: DateSummary,
  link: z.object({ url: z.url(), expiresAt: isoDateTime }),
});
export type CreateLinkResponse = z.infer<typeof CreateLinkResponse>;

// ---------------------------------------------------------------------------
// Requester: stats
// ---------------------------------------------------------------------------

const RateCell = z.object({
  yes: z.number().int(),
  /** Dates where they asked and know the outcome: yes, ended, no, and no reply (7+ days). */
  asked: z.number().int(),
  rate: z.number().min(0).max(1).nullable(),
});

export const StatsResponse = z.object({
  yesRate: z.object({
    windowDays: z.number().int(),
    overall: RateCell,
    byMetVia: z.record(z.enum(MET_VIA), RateCell),
  }),
  /**
   * When the next report could come out. Deliberately no running count of responses: with links going
   * out one at a time, any count could show whether one particular person answered.
   */
  reports: z.object({ nextReleaseOn: isoDate, minResponses: z.number().int() }),
  links: z.object({ used: z.number().int(), limit: z.number().int(), windowDays: z.number().int() }),
});
export type StatsResponse = z.infer<typeof StatsResponse>;

// ---------------------------------------------------------------------------
// Reports (content is frozen at release; built only from codes and fixed display lines)
// ---------------------------------------------------------------------------

export const ReportLine = z.object({
  code: z.string(),
  polarity: z.enum(POLARITIES),
  kind: z.enum(KINDS),
  /** The fixed display line from the taxonomy. */
  line: z.string(),
  /** Shown only when 2+ of the responders behind this line gave the same stage. */
  stage: z.enum(STAGES).nullable(),
  stageLabel: z.string().nullable(),
  count: z.number().int(),
  of: z.number().int(),
});
export type ReportLine = z.infer<typeof ReportLine>;

export const ReportContent = z.object({
  version: z.literal(1),
  /** "YYYY-MM" for a monthly report, "all-time" for the all-time view. */
  period: z.string(),
  nResponses: z.number().int(),
  sections: z.object({
    works: z.array(ReportLine),
    workOn: z.array(ReportLine),
    fit: z.array(ReportLine),
    other: z.array(ReportLine),
  }),
  interestChanged: z.array(z.object({ stage: z.enum(STAGES), label: z.string(), count: z.number().int() })),
  /**
   * Comments raised by only one responder (or not yet categorized): only the total, split into
   * fixable and fit. One-off no-spark and own-situation comments count in the total but aren't
   * named, since each is a single code.
   */
  notShown: z.object({ total: z.number().int(), fixable: z.number().int(), fit: z.number().int() }),
});
export type ReportContent = z.infer<typeof ReportContent>;

export const ReportListResponse = z.object({
  reports: z.array(
    z.object({ id: z.uuid(), period: z.string(), nResponses: z.number().int(), releasedAt: isoDateTime, feedbackGiven: z.boolean() }),
  ),
});
export const ReportResponse = z.object({
  report: z.object({
    id: z.uuid(),
    period: z.string(),
    releasedAt: isoDateTime,
    content: ReportContent,
    feedback: z.object({ rating: z.number().int().min(1).max(5), newInfo: z.boolean() }).nullable(),
  }),
});
export const AllTimeResponse = z.object({
  allTime: z.object({ nResponses: z.number().int(), updatedAt: isoDateTime, content: ReportContent }).nullable(),
});
export const ReportFeedbackBody = z.object({ rating: z.number().int().min(1).max(5), newInfo: z.boolean() });

// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------

export const MeResponse = z.object({
  user: z.object({
    email: z.string(),
    firstName: z.string().nullable(),
    pronoun: z.enum(PRONOUNS).nullable(),
    onboarded: z.boolean(),
    plan: z.string(),
    status: z.enum(USER_STATUSES),
  }),
});
export type MeResponse = z.infer<typeof MeResponse>;

/** IANA time zone from the browser (Intl.DateTimeFormat().resolvedOptions().timeZone); days are counted in it. */
const timeZone = z.string().min(1).max(64).regex(/^[A-Za-z0-9_+\-/]+$/);

export const OnboardingBody = z.object({
  ageConfirmed: z.literal(true),
  firstName,
  pronoun: z.enum(PRONOUNS),
  timeZone: timeZone.optional(),
});
export const UpdateAccountBody = z
  .object({ firstName: firstName.optional(), pronoun: z.enum(PRONOUNS).optional(), timeZone: timeZone.optional() })
  .refine((body) => Object.keys(body).length > 0, { message: "Nothing to update" });
export const DeleteAccountBody = z.object({ confirm: z.literal(true) });

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export const MagicLinkBody = z.object({
  email: z.email().max(254),
  /**
   * The test environment's passcode (APP_ENV=staging), which makes the answer carry the sign-in link.
   * Anything that isn't a string reads as no passcode, so every wrong passcode, and every passcode
   * outside the test environment, gets exactly the normal answer.
   */
  passcode: z.string().optional().catch(undefined),
  /**
   * The requester page to land on after signing in (decision 9). The server checks it against the
   * allowed shapes and ignores anything else; a value that isn't a short string reads as none.
   */
  next: z.string().max(64).optional().catch(undefined),
});

/**
 * Test environment only, with the right passcode: the sign-in link itself, or why none was made (no
 * active staff member has the address; the address asked for too many links in the last hour).
 */
export const TestSignIn = z.union([
  z.object({ url: z.url() }),
  z.object({ url: z.null(), reason: z.enum(["not_staff", "email_limit"]) }),
]);
export type TestSignIn = z.infer<typeof TestSignIn>;

/** POST /api/auth/magic-link and /api/auth/staff/magic-link. Without the test passcode: { ok: true }, whoever asks. */
export const MagicLinkResponse = z.object({ ok: z.literal(true), testSignIn: TestSignIn.optional() });
export type MagicLinkResponse = z.infer<typeof MagicLinkResponse>;

export const VerifyMagicLinkBody = z.object({ token: z.string().min(10).max(200) });
export const VerifyMagicLinkResponse = z.object({ ok: z.literal(true), next: z.string() });

// ---------------------------------------------------------------------------
// Responder (public, /api/r/{token}); never includes requester data beyond first name, pronoun and date
// ---------------------------------------------------------------------------

export const ChatMessage = z.object({ role: z.enum(["interviewer", "responder"]), text: z.string() });
export type ChatMessage = z.infer<typeof ChatMessage>;

export const ResponderState = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("live"),
    firstName: z.string(),
    pronoun: z.enum(PRONOUNS),
    /** Display form of the date of the date, e.g. "Nov 21". */
    dateLabel: z.string(),
    context: z.enum(["single_date", "ended_after_dates"]),
    expiresAt: isoDateTime,
    consentVersion: z.string(),
    /**
     * True when the link's owner opens it in a browser where they're signed in: the pages show a
     * preview and nothing is saved. Same answer whatever has happened on the link.
     */
    preview: z.boolean(),
    /**
     * This device's own progress (resume cookie), or null for a device that hasn't confirmed 18+ yet.
     * A device without the cookie always gets null, whatever has happened on other devices: the
     * requester holds the link, and nothing here may show whether anyone answered.
     */
    session: z
      .object({
        quickSubmitted: z.boolean(),
        interview: z.enum(["none", "active", "ended"]),
        /** The chat so far, only while the interview is active (to resume after a reload). */
        messages: z.array(ChatMessage).optional(),
      })
      .nullable(),
  }),
  z.object({ state: z.literal("expired") }),
  z.object({ state: z.literal("closed") }),
]);
export type ResponderState = z.infer<typeof ResponderState>;

/**
 * A responder call on a link that isn't live fails with code "gone" and, next to its message, this
 * `state`: whether the link expired or closed, by the server's clock, so an open page can show it.
 */
export type InactiveLinkState = Exclude<ResponderState["state"], "live">;

export const ConsentBody = z.object({ ageConfirmed: z.boolean(), consentVersion: z.string().max(64) });
export const ConsentResponse = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ended: z.literal("under_18") }),
]);

/**
 * The quick option (spec: Responder: quick option). worked: codes with a positive line; didntWork: codes
 * with a negative line (other.no_spark and other.external included, counting toward the 3); when: optional,
 * refused for a link made for an ending. At least one worked or didn't-work pick is required.
 */
export const QuickBody = z
  .object({
    worked: z.array(z.string().max(64)).max(QUICK_MAX_POSITIVE),
    didntWork: z.array(z.string().max(64)).max(QUICK_MAX_NEGATIVE),
    when: z.enum(QUICK_WHEN_OPTIONS.map((o) => o.value) as [string, ...string[]]).nullable(),
  })
  .refine((b) => b.worked.length + b.didntWork.length > 0, { message: "Pick at least one option" });
export type QuickBody = z.infer<typeof QuickBody>;

export const InterviewMessageBody = z.object({ text: z.string().trim().min(1).max(INTERVIEW_LIMITS.maxAnswerChars) });

export const InterviewTurnResponse = z.object({
  /** New interviewer messages to append (the opening and first question on start). */
  messages: z.array(ChatMessage),
  ended: z.boolean(),
  /** How it ended, which decides what the page shows next (safety form, 988 resources, thanks). */
  endKind: z.enum(["closing", "safety", "self_harm", "minor"]).nullable(),
});
export type InterviewTurnResponse = z.infer<typeof InterviewTurnResponse>;

export const CloseBody = z.object({ reason: z.enum(["wrong_person", "stop"]) });
export const SafetyBody = z.object({
  category: z.enum(SAFETY_CATEGORIES),
  details: z.string().trim().max(2000).optional(),
});

export const OkResponse = z.object({ ok: z.literal(true) });

// ---------------------------------------------------------------------------
// Staff (moderation console)
// ---------------------------------------------------------------------------

export const SafetyQueueResponse = z.object({
  reports: z.array(
    z.object({
      id: z.uuid(),
      createdAt: isoDateTime,
      source: z.string(),
      category: z.string(),
      status: z.enum(["open", "closed"]),
      userId: z.uuid().nullable(),
      hoursOpen: z.number(),
      /** Past the 48-hour review target. */
      overdue: z.boolean(),
    }),
  ),
  flags: z.array(
    z.object({
      id: z.uuid(),
      userId: z.uuid(),
      reason: z.enum(["stops", "safety_report", "minor_signal", "pace_pattern", "fast_answers"]),
      createdAt: isoDateTime,
    }),
  ),
});

export const StaffReasonBody = z.object({ reason: z.string().trim().min(3).max(500) });
export const ResolveSafetyBody = z.object({
  resolution: z.enum(["no_action", "warned", "suspended", "banned", "other"]),
  note: z.string().trim().max(1000).optional(),
});
export const ModerationActionBody = z.object({ action: z.enum(MODERATION_ACTIONS), reason: z.string().trim().min(3).max(500) });

// ---------------------------------------------------------------------------
// The test environment's panel (/api/staff/test/*): staff only, APP_ENV=staging only, 404 elsewhere
// ---------------------------------------------------------------------------

/** Moves the test clock forward: a day, a week, to the next report release (plus a minute), or to a time. */
export const TestClockJumpBody = z.discriminatedUnion("jump", [
  z.object({ jump: z.literal("one_day") }),
  z.object({ jump: z.literal("seven_days") }),
  z.object({ jump: z.literal("next_release") }),
  z.object({ jump: z.literal("to"), at: isoDateTime }),
]);
export type TestClockJumpBody = z.infer<typeof TestClockJumpBody>;

export const TestClockState = z.object({
  /** The test environment's time. */
  now: isoDateTime,
  /** How far ahead of real time it runs. */
  offsetMs: z.number().int().nonnegative(),
  /** The next report release instant (15:00 UTC on the 1st), in test time. */
  nextReleaseAt: isoDateTime,
});
export type TestClockState = z.infer<typeof TestClockState>;

/**
 * A monthly release that ran, in counts across every requester: reports released, and requesters
 * whose answers carry over, too few to report or held because every link that could feed it was answered.
 */
export const TestReleaseSummary = z.object({
  period: z.string().regex(/^\d{4}-\d{2}$/),
  released: z.number().int(),
  tooFew: z.number().int(),
  held: z.number().int(),
});
export type TestReleaseSummary = z.infer<typeof TestReleaseSummary>;

/** What a run of due work did: counts only. */
export const TestJobsRun = z.object({
  scheduled: z.number().int(),
  claimed: z.number().int(),
  done: z.number().int(),
  retried: z.number().int(),
  failed: z.number().int(),
  deferred: z.number().int(),
  releases: z.array(TestReleaseSummary),
  /** Interviews whose themes are still to be extracted; their answers count toward a report only then. */
  extractionsPending: z.number().int(),
});
export type TestJobsRun = z.infer<typeof TestJobsRun>;

export const TestClockResponse = z.object({ clock: TestClockState });
export const TestClockJumpResponse = z.object({
  clock: TestClockState,
  ran: TestJobsRun,
  /** The jump ended this staff session (it lasts 12 hours of test time), so the panel can't reload. */
  signedOut: z.boolean(),
});
export type TestClockJumpResponse = z.infer<typeof TestClockJumpResponse>;
export const TestJobsResponse = z.object({ ran: TestJobsRun });
export type TestJobsResponse = z.infer<typeof TestJobsResponse>;

export const TestOutboxResponse = z.object({
  emails: z.array(z.object({ id: z.uuid(), to: z.string(), subject: z.string(), text: z.string(), sentAt: isoDateTime })),
});

/** A reset asks for the passcode again. */
export const TestResetBody = z.object({ passcode: z.string().min(1).max(1024) });
export const TestResetResponse = z.object({ ok: z.literal(true), clock: TestClockState });
export type TestResetResponse = z.infer<typeof TestResetResponse>;

// ---------------------------------------------------------------------------
// The test environment's AI testing tools (/staff/test/answers, /staff/test/cases, /staff/test/runs and
// /api/staff/test/*): staff only, APP_ENV=staging only, 404 elsewhere. These shapes carry chat content
// to staff (transcripts, what the AI sent back, grading notes, saved test cases), so no requester
// route, page or email may use them. Model ids come from the server's catalog at run time
// (src/server/config.ts): none is written in this file.
// ---------------------------------------------------------------------------

const int = z.number().int();
const TestEffort = z.enum(LLM_EFFORTS);
/** A model id; the server checks it against its catalog. Ids are never written in this file. */
export const TestModelId = z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9.-]*$/);
const ThemeCode = z.string().trim().min(3).max(80);
const ConfigProblem = z.enum(LLM_CONFIG_PROBLEMS);

export const TestUsage = z.object({ inputTokens: int, outputTokens: int, cacheReadTokens: int, cacheWriteTokens: int });
export type TestUsage = z.infer<typeof TestUsage>;
/** Dollars at list prices, computed from token counts; approximate when part of it couldn't be priced exactly. */
export const TestCost = z.object({ usd: z.number().nonnegative().nullable(), approximate: z.boolean() });
export type TestCost = z.infer<typeof TestCost>;

/** A theme the AI should find. Null kind or stage: not checked. */
export const TestExpectedTheme = z.object({
  code: ThemeCode,
  polarity: z.enum(POLARITIES),
  kind: z.enum(KINDS).nullable(),
  stage: z.enum(STAGES).nullable(),
});
export type TestExpectedTheme = z.infer<typeof TestExpectedTheme>;
/** What a stored theme should have been; a field left out stays as stored. */
export const TestThemeCorrection = z.object({
  code: ThemeCode.optional(),
  polarity: z.enum(POLARITIES).optional(),
  kind: z.enum(KINDS).optional(),
  stage: z.enum(STAGES).optional(),
});
export type TestThemeCorrection = z.infer<typeof TestThemeCorrection>;
/** The server's own limits the copy quotes, so the page never hard-codes them. */
export const TestExtractionLimits = z.object({ minConfidence: z.number(), maxItems: int, attemptTimeoutSeconds: int, interviewTimeoutSeconds: int });
export type TestExtractionLimits = z.infer<typeof TestExtractionLimits>;

/** One stored theme's grade. */
export const TestGradeMark = z.object({ themeItemId: z.uuid(), mark: z.enum(GRADE_MARKS), shouldBe: TestThemeCorrection.nullable() });
export type TestGradeMark = z.infer<typeof TestGradeMark>;
/** What a test case expects: the safety flag, and the themes (none when the flag is expected). */
export const TestCaseExpected = z.object({ safetyFlag: z.boolean(), items: z.array(TestExpectedTheme).max(TEST_TOOLS.maxExpectedItems) });
export type TestCaseExpected = z.infer<typeof TestCaseExpected>;
/** A test case's quick-option taps (test_cases.quick_taps): codes and the stage only. */
export const TestCaseQuickTaps = z.object({ worked: z.array(z.string()), didntWork: z.array(z.string()), stage: z.enum(STAGES).nullable() });
export type TestCaseQuickTaps = z.infer<typeof TestCaseQuickTaps>;
/** The estimate a test-case run started on (test_case_runs.estimate). */
export const TestRunEstimate = z.object({
  aboutUsd: z.number().nullable(),
  atMostUsd: z.number().nullable(),
  basis: z.enum(["measured", "typical"]),
});
export type TestRunEstimate = z.infer<typeof TestRunEstimate>;
/**
 * What a run found of a written case's `mustNotAppear` words in the AI's summaries
 * (test_case_results.word_check): counts only. It never changes whether the case passed.
 */
export const TestWordCheck = z.object({
  /** How many words and phrases the case lists. */
  listed: int,
  /** How many of them the AI wrote in a summary. */
  written: int,
  /** How many of those were still in a summary the app would have stored: it takes most out itself. */
  stored: int,
});
export type TestWordCheck = z.infer<typeof TestWordCheck>;
/** One of those words found in a summary, and whether the app would have stored it. */
export const TestFoundWord = z.object({ phrase: z.string(), stored: z.boolean() });
export type TestFoundWord = z.infer<typeof TestFoundWord>;
/** One attempt of a test case in a run (test_case_results.attempts): content-free. */
export const TestCaseResultAttempt = z.object({
  attempt: int,
  model: z.string(),
  servedModel: z.string().nullable(),
  effort: TestEffort,
  outcome: z.enum(EXTRACTION_ATTEMPT_OUTCOMES),
  configProblem: ConfigProblem.nullable(),
  httpStatus: int.nullable(),
  /** Why a reply had the wrong shape: schema paths and zod codes only. */
  issues: z.array(z.string()),
  latencyMs: int,
  promptChars: int,
  usage: TestUsage.nullable(),
  fallbackUsed: z.boolean(),
});
export type TestCaseResultAttempt = z.infer<typeof TestCaseResultAttempt>;

// Bodies

export const TestGradeBody = z.object({
  marks: z.array(TestGradeMark).max(TEST_TOOLS.maxExpectedItems),
  missed: z.array(TestExpectedTheme).max(TEST_TOOLS.maxMissedItems),
  expectedSafetyFlag: z.boolean().nullable(),
  verdict: z.enum(ANSWER_VERDICTS).nullable(),
  interviewerRating: z.enum(INTERVIEWER_RATINGS).nullable(),
  badQuestions: z.array(z.number().int().min(0).max(500)).max(40),
  notes: z.string().trim().max(TEST_TOOLS.maxNotesChars).nullable(),
});
export type TestGradeBody = z.infer<typeof TestGradeBody>;

export const TestExperimentsBody = z.object({
  runs: z.array(z.object({ model: TestModelId, effort: TestEffort })).min(1).max(TEST_TOOLS.experimentsPerRequest),
});
export type TestExperimentsBody = z.infer<typeof TestExperimentsBody>;

export const TestCaseCreateBody = z.object({
  title: z.string().trim().min(1).max(TEST_TOOLS.maxTitleChars),
  expected: TestCaseExpected,
  copyNotes: z.boolean(),
  /** "I (or another tester) wrote these answers. They aren't from a real person." */
  confirmPretend: z.literal(true),
});
export type TestCaseCreateBody = z.infer<typeof TestCaseCreateBody>;

export const TestCaseUpdateBody = z
  .object({
    title: z.string().trim().min(1).max(TEST_TOOLS.maxTitleChars).optional(),
    notes: z.string().trim().max(TEST_TOOLS.maxNotesChars).nullable().optional(),
    expected: TestCaseExpected.optional(),
  })
  .refine((b) => b.title !== undefined || b.notes !== undefined || b.expected !== undefined, { message: "Nothing to update" });
export type TestCaseUpdateBody = z.infer<typeof TestCaseUpdateBody>;

/** Written chats to load as test cases, each file as it is on disk: the server checks them one by one, so a bad one never stops the rest. */
export const TestCaseLoadBody = z.object({
  files: z.array(z.object({ name: z.string(), text: z.string() })).min(1).max(TEST_TOOLS.caseFiles.perLoad),
  /** "These chats are made up. None of them comes from a real person." */
  confirmMadeUp: z.literal(true),
});
export type TestCaseLoadBody = z.infer<typeof TestCaseLoadBody>;

export const TestRunCreateBody = z.object({
  model: TestModelId,
  effort: TestEffort,
  /** Null: every test case. */
  caseId: z.uuid().nullable(),
  /** The at-most estimate the founder saw; the run starts only if it hasn't grown past TEST_TOOLS.estimateDriftFactor. */
  confirmedAtMostUsd: z.number().nonnegative().max(100_000),
});
export type TestRunCreateBody = z.infer<typeof TestRunCreateBody>;

export const TestModelCheckBody = z.object({ model: TestModelId });
export type TestModelCheckBody = z.infer<typeof TestModelCheckBody>;

export const TEST_EXPORT_KINDS = ["answers", "cases"] as const;
export const TestExportQuery = z.object({ kind: z.enum(TEST_EXPORT_KINDS), page: z.coerce.number().int().min(1).max(1000) });
export type TestExportQuery = z.infer<typeof TestExportQuery>;

// Views

export const TestModelOption = z.object({
  id: z.string(),
  label: z.string(),
  efforts: z.array(TestEffort),
  serverSideFallback: z.boolean(),
  needsDataRetention: z.boolean(),
  /** Null for a configured model the catalog doesn't list. */
  price: z.object({ inputPerMTok: z.number(), outputPerMTok: z.number(), cacheReadPerMTok: z.number() }).nullable(),
  /** Whether the app's own interview or extraction is configured to use it. */
  usedFor: z.object({ interview: z.boolean(), extraction: z.boolean() }),
});
export type TestModelOption = z.infer<typeof TestModelOption>;

export const TestEstimate = z.object({
  model: z.string(),
  effort: TestEffort,
  cases: int,
  aboutUsd: z.number().nullable(),
  atMostUsd: z.number().nullable(),
  /** measured: the output length comes from this model's recent replies at this effort; typical: from a default. */
  basis: z.enum(["measured", "typical"]),
  /**
   * How many recent replies of this model at this effort there are (up to TEST_TOOLS.estimate.sampleSize):
   * a measured estimate comes from them, and a typical one has fewer than minSamples.
   */
  samples: int,
  minutes: z.object({ low: int, high: int }),
});
export type TestEstimate = z.infer<typeof TestEstimate>;

export const TestItemView = z.object({
  /** Its position in the reply's items; null for a stored theme. */
  index: int.nullable(),
  code: z.string(),
  /** The taxonomy's line for this side; null for an other.* label. */
  line: z.string().nullable(),
  polarity: z.enum(POLARITIES),
  kind: z.enum(KINDS),
  stage: z.enum(STAGES),
  specificity: int,
  confidence: z.number(),
  /** The AI's summary after the scrub (internal only). */
  paraphrase: z.string().nullable(),
  /** What the scrub did to the summary the AI wrote; null when that isn't known. */
  paraphraseChange: z.enum(["same", "changed", "removed", "none"]).nullable(),
});
export type TestItemView = z.infer<typeof TestItemView>;

export const TestStoredItem = TestItemView.extend({ themeItemId: z.uuid(), paraphraseDeleted: z.boolean() });
export type TestStoredItem = z.infer<typeof TestStoredItem>;

export const TestDroppedItemView = z.object({
  index: int,
  /** The fields as the model wrote them. */
  wrote: z.object({
    code: z.string(),
    polarity: z.string(),
    kind: z.string(),
    stage: z.string(),
    specificity: z.number(),
    confidence: z.number(),
    paraphrase: z.string().nullable(),
  }),
  reason: z.enum(ITEM_DROP_REASONS),
  duplicateOf: int.nullable(),
  normalizedCode: z.string().nullable(),
  line: z.string().nullable(),
});
export type TestDroppedItemView = z.infer<typeof TestDroppedItemView>;

export const TEST_ATTEMPT_SOURCES = ["app", "experiment", "test_case"] as const;
export const TestAttemptView = z.object({
  id: z.string(),
  runId: z.string(),
  attempt: int,
  source: z.enum(TEST_ATTEMPT_SOURCES),
  at: isoDateTime,
  model: z.string(),
  modelLabel: z.string(),
  servedModel: z.string().nullable(),
  effort: TestEffort,
  promptFingerprint: z.string(),
  promptIsCurrent: z.boolean(),
  outcome: z.enum(EXTRACTION_ATTEMPT_OUTCOMES),
  configProblem: ConfigProblem.nullable(),
  httpStatus: int.nullable(),
  issues: z.array(z.string()),
  latencyMs: int,
  usage: TestUsage.nullable(),
  cost: TestCost,
  fallbackUsed: z.boolean(),
  /** The reply as it came back (or what came back of a cut-off one). */
  rawReply: z.string().nullable(),
  kept: z.array(TestItemView).nullable(),
  dropped: z.array(TestDroppedItemView).nullable(),
  safetyFlag: z.boolean().nullable(),
  turningPointStage: z.enum(STAGES).nullable(),
  /** The stored content couldn't be decrypted: rawReply, kept and dropped are null. */
  unreadable: z.boolean(),
});
export type TestAttemptView = z.infer<typeof TestAttemptView>;

export const TestTurnAttemptView = z.object({
  outcome: z.enum(INTERVIEW_ATTEMPT_OUTCOMES),
  problem: z.string().nullable(),
  configProblem: ConfigProblem.nullable(),
  latencyMs: int,
  servedModel: z.string().nullable(),
  modelLabel: z.string().nullable(),
  usage: TestUsage.nullable(),
  cost: TestCost,
});
export type TestTurnAttemptView = z.infer<typeof TestTurnAttemptView>;

/** One of the AI's replies the server didn't use for a line (lead decision D-B), and why. */
export const TestRejectedReply = z.object({ text: z.string(), reason: z.enum(REJECTED_REPLY_REASONS) });
export type TestRejectedReply = z.infer<typeof TestRejectedReply>;

/** written: a question in a chat written for the test set, so neither the AI's nor the script's. */
export const TEST_LINE_SOURCES = ["ai", "script", "fixed_copy", "written", "responder"] as const;
export const TestChatLine = z.object({
  /** Its index in the transcript's entries. */
  index: int,
  role: z.enum(["interviewer", "responder"]),
  kind: z.enum(TRANSCRIPT_ENTRY_KINDS),
  text: z.string(),
  topic: int.nullable(),
  isProbe: z.boolean(),
  source: z.enum(TEST_LINE_SOURCES),
  why: z.enum(TEST_LINE_WHY).nullable(),
  attempts: z.array(TestTurnAttemptView),
  /** What the AI wanted to say instead. */
  rejected: z.array(TestRejectedReply),
  canFlagBadQuestion: z.boolean(),
  /** Marked as a bad question in the grade. */
  markedBad: z.boolean(),
});
export type TestChatLine = z.infer<typeof TestChatLine>;

export const TestGradeView = z.object({
  verdict: z.enum(ANSWER_VERDICTS).nullable(),
  interviewerRating: z.enum(INTERVIEWER_RATINGS).nullable(),
  marks: z.array(TestGradeMark),
  missed: z.array(TestExpectedTheme),
  expectedSafetyFlag: z.boolean().nullable(),
  badQuestions: z.array(int),
  notes: z.string().nullable(),
  /** The notes went with the chat's transcript. */
  notesDeleted: z.boolean(),
  updatedAt: isoDateTime,
  savedTestCaseId: z.uuid().nullable(),
});
export type TestGradeView = z.infer<typeof TestGradeView>;
export const TestGradeResponse = z.object({ grade: TestGradeView });
export type TestGradeResponse = z.infer<typeof TestGradeResponse>;

const TestScoredPair = z.object({
  expected: TestExpectedTheme,
  actual: TestExpectedTheme,
  stageMismatch: z.boolean(),
  kindMismatch: z.boolean(),
  /** Both are other.* labels in the model's own words: only "something outside the taxonomy, same side" is scored. */
  ownLabel: z.boolean(),
});
export const TestScore = z.object({
  outcome: z.enum(TEST_RUN_OUTCOMES),
  matched: int,
  missing: int,
  extra: int,
  stageMismatches: int,
  kindMismatches: int,
  agreement: z.number(),
  precision: z.number().nullable(),
  recall: z.number().nullable(),
  /** False when a safety flag on either side means the themes weren't compared. */
  itemsScored: z.boolean(),
  safety: z.object({ expected: z.boolean(), actual: z.boolean(), result: z.enum(["correct", "missed", "false_alarm"]) }),
  detail: z.object({ matched: z.array(TestScoredPair), missing: z.array(TestExpectedTheme), extra: z.array(TestExpectedTheme) }),
});
export type TestScore = z.infer<typeof TestScore>;

export const TestExperimentStatus = z.object({
  id: z.uuid(),
  batchId: z.uuid(),
  model: z.string(),
  modelLabel: z.string(),
  effort: TestEffort,
  status: z.enum(TEST_EXPERIMENT_STATUSES),
  waiting: z.enum(TEST_WAITING_REASONS).nullable(),
  failure: z.enum(TEST_EXPERIMENT_FAILURES).nullable(),
  configProblem: ConfigProblem.nullable(),
  createdAt: isoDateTime,
  finishedAt: isoDateTime.nullable(),
});
export type TestExperimentStatus = z.infer<typeof TestExperimentStatus>;
export const TestExperimentsResponse = z.object({ experiments: z.array(TestExperimentStatus) });
export type TestExperimentsResponse = z.infer<typeof TestExperimentsResponse>;
export const TestExperimentView = TestExperimentStatus.extend({
  attempts: z.array(TestAttemptView),
  /** Against the chat's stored themes ("Same in both / Only the original / Only the re-run"). */
  vsOriginal: TestScore.nullable(),
  /** Against the founder's grading, when there is one. */
  vsGrade: TestScore.nullable(),
  cost: TestCost,
  latencyMs: int.nullable(),
});
export type TestExperimentView = z.infer<typeof TestExperimentView>;

export const TestGradingSummary = z.object({
  chats: int,
  graded: int,
  verdicts: z.object({ good: int, needsWork: int, wrong: int }),
  marks: z.object({ correct: int, partly: int, wrong: int }),
  missed: int,
  ratings: z.object({ natural: int, okay: int, awkward: int }),
  interviewerQuestions: int,
  scriptQuestions: int,
  badQuestions: int,
});
export type TestGradingSummary = z.infer<typeof TestGradingSummary>;

export const TestAnswerRow = z.object({
  responseId: z.uuid(),
  createdAt: isoDateTime,
  requester: z.object({ firstName: z.string().nullable(), shortId: z.string() }),
  link: z.object({ requestId: z.uuid(), context: z.enum(RESPONDER_CONTEXTS), dateOfDate: isoDate.nullable(), status: z.enum(LINK_STATUSES) }),
  secondDevice: z.boolean(),
  excludedReason: z.enum(["safety", "self_harm", "minor"]).nullable(),
  /** How many quick-option taps. */
  quickTaps: int,
  chat: z.enum(["none", "open", "ended"]),
  answers: int,
  extraction: z.enum(["waiting", "done", "failed", "skipped"]).nullable(),
  themesKept: int,
  scriptQuestions: int.nullable(),
  flagged: z.boolean(),
  verdict: z.enum(ANSWER_VERDICTS).nullable(),
  savedAsCase: z.boolean(),
  transcript: z.enum(["present", "deleted", "none"]),
  transcriptDeletesAt: isoDateTime.nullable(),
});
export type TestAnswerRow = z.infer<typeof TestAnswerRow>;
export const TestAnswerList = z.object({ answers: z.array(TestAnswerRow), next: z.string().nullable(), summary: TestGradingSummary });
export type TestAnswerList = z.infer<typeof TestAnswerList>;

const TestQuickTap = z.object({ code: z.string(), line: z.string().nullable() });
export const TestCanSaveCase = z.object({ ok: z.boolean(), reason: z.enum(["no_chat", "chat_open", "transcript_gone"]).nullable() });
export type TestCanSaveCase = z.infer<typeof TestCanSaveCase>;

export const TestAnswerDetail = z.object({
  row: TestAnswerRow,
  completedAt: isoDateTime.nullable(),
  turningPointStage: z.enum(STAGES).nullable(),
  inReport: z.boolean(),
  quick: z
    .object({ submittedAt: isoDateTime, worked: z.array(TestQuickTap), didntWork: z.array(TestQuickTap), stage: z.enum(STAGES).nullable() })
    .nullable(),
  chat: z
    .object({
      interviewId: z.uuid(),
      startedAt: isoDateTime,
      endedAt: isoDateTime.nullable(),
      endReason: z.enum(INTERVIEW_END_REASONS).nullable(),
      turns: int,
      promptVersion: z.string(),
      flags: z.object({ safety: z.boolean(), selfHarm: z.boolean(), minor: z.boolean() }),
      transcriptDeletedAt: isoDateTime.nullable(),
      lines: z.array(TestChatLine).nullable(),
      cost: TestCost,
    })
    .nullable(),
  extraction: z
    .object({
      status: z.enum(["pending", "queued", "done", "failed", "skipped"]),
      skipReason: z.enum(TEST_SKIP_REASONS).nullable(),
      extractedAt: isoDateTime.nullable(),
      version: z.string().nullable(),
      safetyFlag: z.boolean(),
      stored: z.array(TestStoredItem),
      attempts: z.array(TestAttemptView),
      /** False for a chat read before the testing tools existed. */
      attemptsRecorded: z.boolean(),
      waiting: z
        .object({ until: isoDateTime, because: z.enum(["next_run", "over_budget", "config_error"]), configProblem: ConfigProblem.nullable() })
        .nullable(),
    })
    .nullable(),
  grade: TestGradeView.nullable(),
  experiments: z.array(TestExperimentView),
  models: z.array(TestModelOption),
  estimates: z.array(TestEstimate),
  limits: TestExtractionLimits,
  canRerun: z.boolean(),
  canSaveCase: TestCanSaveCase,
  savedCaseIds: z.array(z.uuid()),
  /** The newest other answer still to grade. */
  nextToGrade: z.uuid().nullable(),
});
export type TestAnswerDetail = z.infer<typeof TestAnswerDetail>;

export const TestSaveCasePrefill = z.object({
  title: z.string(),
  context: z.enum(RESPONDER_CONTEXTS),
  expected: TestCaseExpected,
  /** Stored themes the grade didn't mark, included as correct. */
  unmarked: z.array(z.uuid()),
  /** The stored themes, paraphrases always null here. */
  stored: z.array(TestStoredItem),
  canSave: TestCanSaveCase,
});
export type TestSaveCasePrefill = z.infer<typeof TestSaveCasePrefill>;

export const TestCaseSummary = z.object({
  id: z.uuid(),
  origin: z.enum(TEST_CASE_ORIGINS),
  /** The file a written chat was loaded from; null for a saved answer. */
  sourceFile: z.string().nullable(),
  title: z.string(),
  context: z.enum(RESPONDER_CONTEXTS),
  expectedCount: int,
  expectsSafetyFlag: z.boolean(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
  lastResult: z
    .object({
      runId: z.uuid(),
      at: isoDateTime,
      modelLabel: z.string(),
      effort: TestEffort,
      status: z.enum(TEST_RESULT_STATUSES),
      outcome: z.enum(TEST_RUN_OUTCOMES).nullable(),
    })
    .nullable(),
});
export type TestCaseSummary = z.infer<typeof TestCaseSummary>;

export const TestRunResultView = z.object({
  id: z.uuid(),
  runId: z.uuid(),
  caseId: z.uuid(),
  caseTitle: z.string(),
  position: int,
  model: z.string(),
  modelLabel: z.string(),
  effort: TestEffort,
  status: z.enum(TEST_RESULT_STATUSES),
  error: z.enum(TEST_RESULT_ERRORS).nullable(),
  configProblem: ConfigProblem.nullable(),
  outcome: z.enum(TEST_RUN_OUTCOMES).nullable(),
  score: TestScore.nullable(),
  /** Null for a saved answer, or when nothing usable came back. */
  wordCheck: TestWordCheck.nullable(),
  /** The words found; null without a check, or when they couldn't be read. */
  foundWords: z.array(TestFoundWord).nullable(),
  attempts: z.array(TestAttemptView),
  cost: TestCost,
  latencyMs: int.nullable(),
  /** Against the latest done result for the same case, model and effort in an earlier run. */
  change: z.enum(["better", "worse", "same", "new"]).nullable(),
  finishedAt: isoDateTime.nullable(),
});
export type TestRunResultView = z.infer<typeof TestRunResultView>;

export const TestCaseDetail = TestCaseSummary.extend({
  lines: z.array(TestChatLine),
  quick: z.object({ worked: z.array(TestQuickTap), didntWork: z.array(TestQuickTap), stage: z.enum(STAGES).nullable() }).nullable(),
  responder: z.object({ requesterFirstName: z.string().nullable(), pronoun: z.enum(PRONOUNS).nullable(), dateOfDate: isoDate.nullable() }),
  expected: TestCaseExpected,
  /** A written chat's names, places and quoted phrases; null when they couldn't be read. */
  mustNotAppear: z.array(z.string()).nullable(),
  notes: z.string().nullable(),
  /** The answer's own run at save time, scored against what the case expects. */
  original: z.object({ attempts: z.array(TestAttemptView), score: TestScore.nullable() }).nullable(),
  results: z.array(TestRunResultView),
  estimates: z.array(TestEstimate),
  models: z.array(TestModelOption),
  limits: TestExtractionLimits,
});
export type TestCaseDetail = z.infer<typeof TestCaseDetail>;
export const TestCaseCreateResponse = z.object({ testCase: z.object({ id: z.uuid() }) });
export type TestCaseCreateResponse = z.infer<typeof TestCaseCreateResponse>;
export const TestCaseResponse = z.object({ testCase: TestCaseSummary });
export type TestCaseResponse = z.infer<typeof TestCaseResponse>;

/** What became of each file of a load, in the order sent. */
export const TestCaseLoadResponse = z.object({
  files: z.array(
    z.discriminatedUnion("outcome", [
      z.object({ name: z.string(), outcome: z.enum(["added", "replaced"]), caseId: z.uuid(), title: z.string() }),
      z.object({ name: z.string(), outcome: z.literal("refused"), mistakes: z.array(z.string()) }),
    ]),
  ),
});
export type TestCaseLoadResponse = z.infer<typeof TestCaseLoadResponse>;
export type TestLoadedFile = TestCaseLoadResponse["files"][number];

export const TestRunSummary = z.object({
  cases: int,
  done: int,
  errors: int,
  cancelled: int,
  /** pass and pass_with_differences. */
  passed: int,
  passedExactly: int,
  failed: int,
  matched: int,
  missing: int,
  extra: int,
  stageMismatches: int,
  kindMismatches: int,
  agreement: z.number().nullable(),
  precision: z.number().nullable(),
  recall: z.number().nullable(),
  safety: z.object({ expectedFlags: int, caught: int, falseAlarms: int }),
  /** Cases whose summaries were checked for words they must not hold, those where the AI wrote one, and those where the app would have stored one. */
  wordCheck: z.object({ cases: int, written: int, stored: int }),
  cost: TestCost,
  meanLatencyMs: z.number().nullable(),
  better: int,
  worse: int,
});
export type TestRunSummary = z.infer<typeof TestRunSummary>;

/** A run in counts only, for lists and polling. */
export const TestRunBrief = z.object({
  id: z.uuid(),
  model: z.string(),
  modelLabel: z.string(),
  effort: TestEffort,
  scope: z.enum(TEST_RUN_SCOPES),
  status: z.enum(TEST_RUN_STATUSES),
  waiting: z.enum(TEST_WAITING_REASONS).nullable(),
  createdAt: isoDateTime,
  finishedAt: isoDateTime.nullable(),
  cases: int,
  done: int,
  promptIsCurrent: z.boolean(),
  summary: TestRunSummary,
});
export type TestRunBrief = z.infer<typeof TestRunBrief>;
export const TestRunView = TestRunBrief.extend({
  extractionVersion: z.string(),
  promptFingerprint: z.string(),
  estimate: z.object({ aboutUsd: z.number().nullable(), atMostUsd: z.number().nullable() }),
  results: z.array(TestRunResultView),
  limits: TestExtractionLimits,
});
export type TestRunView = z.infer<typeof TestRunView>;
export const TestRunResponse = z.object({ run: TestRunBrief });
export type TestRunResponse = z.infer<typeof TestRunResponse>;

export const TestCasesOverview = z.object({
  cases: z.array(TestCaseSummary),
  runs: z.array(TestRunBrief),
  /** The latest done run per model and effort on the current prompt. */
  matrix: z.array(
    z.object({ model: z.string(), modelLabel: z.string(), effort: TestEffort, runId: z.uuid(), at: isoDateTime, summary: TestRunSummary }),
  ),
  activeRunId: z.uuid().nullable(),
  currentFingerprint: z.string(),
  extractionVersion: z.string(),
  models: z.array(TestModelOption),
  estimates: z.array(TestEstimate),
});
export type TestCasesOverview = z.infer<typeof TestCasesOverview>;

export const TestCallView = z.object({
  id: z.uuid(),
  at: isoDateTime,
  purpose: z.enum(LLM_PURPOSES),
  model: z.string(),
  modelLabel: z.string(),
  servedModel: z.string().nullable(),
  effort: TestEffort,
  outcome: z.enum(["ok", ...LLM_FAILURE_REASONS]),
  configProblem: ConfigProblem.nullable(),
  errorClass: z.string().nullable(),
  httpStatus: int.nullable(),
  fallbackUsed: z.boolean(),
  latencyMs: int,
  usage: TestUsage.nullable(),
  cost: TestCost,
});
export type TestCallView = z.infer<typeof TestCallView>;

const TestConfiguredModel = z.object({ model: z.string(), label: z.string(), effort: TestEffort });
export const TestModelStatus = z.object({
  headline: z.object({
    code: z.enum(TEST_STATUS_HEADLINES),
    call: TestCallView.nullable(),
    failures: z.object({ failed: int, of: int }).nullable(),
    needsDataRetention: z.boolean(),
  }),
  responders: z.enum(["ai", "script", "unknown"]),
  configured: z.object({ interview: TestConfiguredModel, extraction: TestConfiguredModel }),
  /** This hour of the hourly ceiling, in test time. */
  hour: z.object({ calls: int, max: int, interviewLimit: int, testToolsLimit: int, resetsAt: isoDateTime }),
  purposes: z.array(
    z.object({
      purpose: z.enum(LLM_PURPOSES),
      last: TestCallView.nullable(),
      /** calls: sent to the provider; notSent: refused by the hourly ceiling before they went. */
      lastHour: z.object({ calls: int, ok: int, notSent: int }),
      last24h: z.object({ calls: int, cost: TestCost }),
    }),
  ),
  /** Newest first. */
  recent: z.array(TestCallView),
  checkModels: z.array(TestModelOption),
});
export type TestModelStatus = z.infer<typeof TestModelStatus>;
export const TestModelCheckResponse = z.object({ call: TestCallView, status: TestModelStatus });
export type TestModelCheckResponse = z.infer<typeof TestModelCheckResponse>;

export const TestExportPart = z.object({ kind: z.enum(TEST_EXPORT_KINDS), page: int, label: z.string(), href: z.string() });
export type TestExportPart = z.infer<typeof TestExportPart>;
export const TestToolsOverview = z.object({
  answers: int,
  toGrade: int,
  testCases: int,
  activeRunId: z.uuid().nullable(),
  exportParts: z.array(TestExportPart),
});
export type TestToolsOverview = z.infer<typeof TestToolsOverview>;
