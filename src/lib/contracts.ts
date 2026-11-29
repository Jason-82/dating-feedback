import { z } from "zod";
import {
  DATE_OUTCOMES,
  DISPLAY_OUTCOMES,
  KINDS,
  LINK_STATUSES,
  MET_VIA,
  MODERATION_ACTIONS,
  POLARITIES,
  PRONOUNS,
  QUICK_MAX_NEGATIVE,
  QUICK_MAX_POSITIVE,
  QUICK_WHEN_OPTIONS,
  SAFETY_CATEGORIES,
  STAGES,
  TEMPLATE_IDS,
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
