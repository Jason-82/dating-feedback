import { randomUUID } from "node:crypto";
import { and, asc, count, eq, gt, type SQL } from "drizzle-orm";
import type { CreateDateBody, CreateLinkBody, CreateLinkResponse, DateSummary, UpdateDateBody } from "@/lib/contracts";
import {
  DATE_OUTCOMES,
  LINK_TTL_DAYS,
  MET_VIA,
  NO_REPLY_WAIT_DAYS,
  type DateOutcome,
  type MetVia,
  type ResponderContext,
  type TemplateId,
} from "@/lib/domain";
import { addDays, DAY_MS } from "../clock";
import type { AppContext } from "../context";
import { hashToken, LINK_TOKEN_BYTES, randomToken } from "../crypto/tokens";
import type { Db } from "../db/client";
import { dates, requesterEvents, requests, users } from "../db/schema";
import { AppError } from "../errors";
import { addDaysToDay } from "../reports/periods";
import { allowedTemplates, computeLinkOffer, type LinkOffer } from "./offer";
import {
  isUuid,
  labelAad,
  outcomeStateOf,
  parseStoredOutcome,
  readDateSummaries,
  toDateSummary,
  type DateOwner,
  type DateRow,
} from "./summary";
import { dayIn, isCalendarDay, type CalendarDay } from "./today";

/**
 * The requester's date log and feedback links (spec revision 2: Requester: log a date, send the
 * feedback link; Edge cases). Every rule about days is counted in the requester's own time zone.
 *
 * Privacy: nothing here reads or returns anything a responder did. Deleting a date withdraws its
 * link but keeps the link record, any response and the requester_events log, so deleting can never
 * show whether that person answered, change a report, or free a link slot.
 */

/** A label is 1 to 60 characters after trimming, counted in code points (spec: Outcome rules). */
export const LABEL_MAX_CHARS = 60;
/** The date of the date can be at most this many days before the requester's today ("12 months back"). */
export const DATE_MAX_AGE_DAYS = 365;
/**
 * The rolling window of the link cap: config.linksPer30Days links (LINKS_PER_30_DAYS, or the test
 * environment's higher cap) per this many days.
 */
export const LINK_WINDOW_DAYS = 30;

const ENDED_ONLY_AFTER_YES = "A date can be marked as ended only after a yes.";
const isEnding = (outcome: DateOutcome | null): boolean => outcome === "ended" || outcome === "i_ended";
const LINK_ALREADY_MADE = "This date already has a feedback link. Links can't be reissued.";

/** Columns of `dates` an update may write. */
type DateChanges = Partial<typeof dates.$inferInsert>;

/** A validated edit. `outcome` is present when the outcome or the day asked changed; both are then written. */
interface DatePatch {
  label?: string;
  dateOfDate?: CalendarDay;
  metVia?: MetVia;
  outcome?: { outcome: DateOutcome | null; askedOn: CalendarDay | null };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** The requester's whole log, newest date of the date first. */
export async function listDates(ctx: AppContext, user: DateOwner): Promise<DateSummary[]> {
  return readDateSummaries(ctx, user);
}

/** One of the requester's dates; another requester's date, or an unknown id, is not found. */
export async function getDate(ctx: AppContext, user: DateOwner, dateId: string): Promise<DateSummary> {
  return requireSummary(ctx, user, dateId);
}

// ---------------------------------------------------------------------------
// Logging and editing a date
// ---------------------------------------------------------------------------

/**
 * Logs a date. The outcome can come now or later; "ended" can't come first, since it only follows a
 * yes. A waiting outcome without the day they asked counts from the requester's today.
 */
export async function createDate(ctx: AppContext, user: DateOwner, body: CreateDateBody): Promise<DateSummary> {
  const now = ctx.clock.now();
  const today = dayIn(now, user.timeZone);
  const label = normalizeLabel(body.label);
  const dateOfDate = checkDateOfDate(body.dateOfDate, today);
  const metVia = checkMetVia(body.metVia);
  const outcome = initialOutcome(body.outcome);
  const askedOn = initialAskedOn(body.askedOn, outcome, dateOfDate, today);

  const id = randomUUID();
  const [row] = await ctx.db
    .insert(dates)
    .values({
      id,
      userId: user.id,
      labelEnc: ctx.crypto.encrypt(label, labelAad(id)),
      dateOfDate,
      metVia,
      outcome,
      askedOn,
      outcomeAt: outcome !== null || askedOn !== null ? now : null,
      reminderSentAt: null,
      createdAt: now,
    })
    .returning();
  if (!row) throw new Error("Date insert returned no row");
  return toDateSummary(ctx, row, null, now, today);
}

/**
 * Edits a date. The label, the outcome and the day asked can change at any time; the date of the
 * date and how they met only until the date has a link, since the link was made for them. Changing
 * the outcome never touches an existing link. The row is locked so an edit and a link creation for
 * the same date can't interleave.
 */
export async function updateDate(
  ctx: AppContext,
  user: DateOwner,
  dateId: string,
  body: UpdateDateBody,
): Promise<DateSummary> {
  const now = ctx.clock.now();
  const today = dayIn(now, user.timeZone);
  return ctx.db.transaction(async (tx) => {
    const current = await lockOwnDate(tx, user.id, dateId);
    const patch = planDateUpdate(current, body, today, await dateHasLink(tx, current.id));
    const changes = toColumnChanges(ctx, current.id, patch, now);
    if (changes) await tx.update(dates).set(changes).where(eq(dates.id, current.id));
    return requireSummary({ db: tx, clock: ctx.clock, crypto: ctx.crypto }, user, current.id);
  });
}

/**
 * Deletes a date: its label and outcome go, and a link that is still live (stored live and inside
 * its 7 days) is withdrawn, so its responder sees the closed page. The link record stays, detached
 * by the foreign key (date_id becomes null), and so do any response, theme items and
 * requester_events: answers already sent stay pooled, so deleting a date can't show whether that
 * person answered, change a report, or free a link slot. Any other link keeps its status as it is
 * (stopped, wrong person, or expired, including one past its 7 days that the expiry job hasn't
 * recorded yet). Safety reports are untouched.
 */
export async function deleteDate(ctx: AppContext, user: DateOwner, dateId: string): Promise<void> {
  const now = ctx.clock.now();
  await ctx.db.transaction(async (tx) => {
    const date = await lockOwnDate(tx, user.id, dateId);
    await tx
      .update(requests)
      .set({ status: "withdrawn", closedAt: now })
      .where(and(eq(requests.dateId, date.id), eq(requests.status, "live"), gt(requests.expiresAt, now)));
    await tx.delete(dates).where(eq(dates.id, date.id));
  });
  ctx.logger.info("date_deleted", { user_id: user.id, date_id: dateId });
}

// ---------------------------------------------------------------------------
// The feedback link
// ---------------------------------------------------------------------------

/**
 * Makes the date's one feedback link (spec: Requester: send the feedback link). The preconditions are
 * checked in a fixed order, each with its own error, so the date detail can say which one failed:
 * the account is active, onboarding is done, the date is theirs, it has no link yet (whatever that
 * link's status), the offer is open, the template fits, and the requester made fewer than the cap
 * (12, config.linksPer30Days) links in the last 30 days (links of deleted dates included).
 *
 * The requester's row is locked first, so two links made at once can't both slip under the cap; the
 * date's row is locked next, so a second link for the same date waits and then sees the first. The
 * raw token exists only in the returned URL: the database keeps only its hash, and it is never logged.
 */
export async function createFeedbackLink(
  ctx: AppContext,
  user: Pick<DateOwner, "id">,
  dateId: string,
  body: CreateLinkBody,
): Promise<CreateLinkResponse> {
  const now = ctx.clock.now();
  const expiresAt = addDays(now, LINK_TTL_DAYS);
  const made = await ctx.db.transaction(async (tx) => {
    const owner = await lockLinkSender(tx, user.id);
    const today = dayIn(now, owner.timeZone);
    const date = await lockOwnDate(tx, owner.id, dateId);
    if (await dateHasLink(tx, date.id)) throw new AppError("conflict", LINK_ALREADY_MADE);
    const offer = computeLinkOffer(outcomeStateOf(date), today, false);
    if (!offer.available) throw offerNotOpen(offer);
    const templateId = checkTemplate(body.templateId, offer);
    await checkLinkCap(tx, owner, now, ctx.config.linksPer30Days);

    const token = randomToken(LINK_TOKEN_BYTES);
    const requestId = await insertLink(tx, { date, templateId, tokenHash: hashToken(token), now, expiresAt });
    await tx.insert(requesterEvents).values({ id: randomUUID(), userId: owner.id, kind: "link_created", createdAt: now });
    const context = date.outcome === "ended" ? "ended_after_dates" : "single_date";
    const summary = toDateSummary(ctx, date, { status: "live", createdAt: now, expiresAt, templateId, context }, now, today);
    return { token, requestId, templateId, summary };
  });

  ctx.logger.info("feedback_link_created", {
    user_id: user.id,
    date_id: made.summary.id,
    request_id: made.requestId,
    template_id: made.templateId,
  });
  return {
    date: made.summary,
    link: { url: `${ctx.config.appUrl}/r/${made.token}`, expiresAt: expiresAt.toISOString() },
  };
}

/** Links the requester made in the cap's window (the last 30 days), counting links of deleted dates. */
export async function countLinksInWindow(ctx: Pick<AppContext, "db" | "clock">, userId: string): Promise<number> {
  const [row] = await ctx.db
    .select({ n: count() })
    .from(requesterEvents)
    .where(linksMadeSince(userId, linkWindowStart(ctx.clock.now())));
  return row?.n ?? 0;
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/** Applies the outcome rules to an edit; throws on the first field that breaks one. */
function planDateUpdate(current: DateRow, body: UpdateDateBody, today: CalendarDay, hasLink: boolean): DatePatch {
  if (!hasAnyField(body)) throw new AppError("bad_request", "Nothing to update.");
  const patch: DatePatch = { ...planDetails(current, body, today, hasLink) };
  if (body.label !== undefined) patch.label = normalizeLabel(body.label);
  const outcome = planOutcome(current, body, patch.dateOfDate ?? current.dateOfDate, today);
  if (outcome) patch.outcome = outcome;
  return patch;
}

/**
 * The date of the date and how they met. Sending the stored value again isn't a change, so a form
 * that resends every field still works once the date has a link.
 */
function planDetails(
  current: DateRow,
  body: UpdateDateBody,
  today: CalendarDay,
  hasLink: boolean,
): Pick<DatePatch, "dateOfDate" | "metVia"> {
  const dateOfDate = body.dateOfDate !== undefined && body.dateOfDate !== current.dateOfDate ? body.dateOfDate : undefined;
  const metVia = body.metVia !== undefined && body.metVia !== current.metVia ? checkMetVia(body.metVia) : undefined;
  if (dateOfDate === undefined && metVia === undefined) return {};
  if (hasLink) throw new AppError("conflict", "The date and how you met can't change once the date has a feedback link.");
  const details: Pick<DatePatch, "dateOfDate" | "metVia"> = {};
  if (dateOfDate !== undefined) details.dateOfDate = checkDateOfDate(dateOfDate, today);
  if (metVia !== undefined) details.metVia = metVia;
  return details;
}

/** The outcome and the day asked, which change together; null when neither changes. */
function planOutcome(current: DateRow, body: UpdateDateBody, dateOfDate: CalendarDay, today: CalendarDay): DatePatch["outcome"] | null {
  const currentOutcome = parseStoredOutcome(current.outcome);
  const outcome = nextOutcome(currentOutcome, body.outcome);
  const askedOn = nextAskedOn(current.askedOn, body.askedOn, outcome, today);
  if (askedOn !== null && askedOn !== current.askedOn) checkAskedOn(askedOn, dateOfDate, today);
  else if (askedOn !== null && dateOfDate !== current.dateOfDate) checkAskedNotBeforeDate(askedOn, dateOfDate);
  if (outcome === currentOutcome && askedOn === current.askedOn) return null;
  return { outcome, askedOn };
}

/** yes, no, waiting and not_asked can follow any outcome; the endings only a yes or an ending; nothing clears an outcome. */
function nextOutcome(current: DateOutcome | null, requested: string | null | undefined): DateOutcome | null {
  if (requested === undefined) return current;
  if (requested === null) throw new AppError("bad_request", "An outcome can be changed but not cleared.");
  const outcome = parseOutcomeInput(requested);
  // The endings are offered only after a yes, so neither can be used to skip the 7-day wait.
  if (isEnding(outcome) && current !== "yes" && !isEnding(current)) throw new AppError("conflict", ENDED_ONLY_AFTER_YES);
  return outcome;
}

/**
 * The day they asked is kept when the outcome changes. Switching to waiting without one counts from
 * today; editing it moves the 7-day point (outcome_at moves too, which the reminder reads).
 */
function nextAskedOn(
  stored: CalendarDay | null,
  requested: string | null | undefined,
  outcome: DateOutcome | null,
  today: CalendarDay,
): CalendarDay | null {
  if (requested === null) throw new AppError("bad_request", "The day you asked can be changed but not cleared.");
  if (requested !== undefined) return requested;
  if (outcome === "waiting" && stored === null) return today;
  return stored;
}

function initialOutcome(value: string | null | undefined): DateOutcome | null {
  if (value === undefined || value === null) return null;
  const outcome = parseOutcomeInput(value);
  if (isEnding(outcome)) throw new AppError("bad_request", ENDED_ONLY_AFTER_YES);
  return outcome;
}

function initialAskedOn(
  value: string | null | undefined,
  outcome: DateOutcome | null,
  dateOfDate: CalendarDay,
  today: CalendarDay,
): CalendarDay | null {
  const askedOn = value ?? (outcome === "waiting" ? today : null);
  if (askedOn !== null) checkAskedOn(askedOn, dateOfDate, today);
  return askedOn;
}

function normalizeLabel(value: string): string {
  const label = typeof value === "string" ? value.trim() : "";
  const length = [...label].length;
  if (length < 1 || length > LABEL_MAX_CHARS) {
    throw new AppError("bad_request", `Use 1 to ${LABEL_MAX_CHARS} characters for the label.`);
  }
  return label;
}

/** No later than the requester's today, and no more than 365 days before it. */
function checkDateOfDate(value: string, today: CalendarDay): CalendarDay {
  if (!isCalendarDay(value)) throw new AppError("bad_request", "Enter a valid date.");
  if (value > today) throw new AppError("bad_request", "The date can't be in the future.");
  if (value < addDaysToDay(today, -DATE_MAX_AGE_DAYS)) {
    throw new AppError("bad_request", "The date can't be more than 12 months ago.");
  }
  return value;
}

/** Not before the date of the date, and not after the requester's today. */
function checkAskedOn(value: string, dateOfDate: CalendarDay, today: CalendarDay): CalendarDay {
  if (!isCalendarDay(value)) throw new AppError("bad_request", "Enter a valid day for when you asked.");
  checkAskedNotBeforeDate(value, dateOfDate);
  if (value > today) throw new AppError("bad_request", "The day you asked can't be in the future.");
  return value;
}

function checkAskedNotBeforeDate(askedOn: CalendarDay, dateOfDate: CalendarDay): void {
  if (askedOn < dateOfDate) throw new AppError("bad_request", "The day you asked can't be before the date.");
}

function checkMetVia(value: string): MetVia {
  if (!(MET_VIA as readonly string[]).includes(value)) throw new AppError("bad_request", "Choose how you met.");
  return value as MetVia;
}

function parseOutcomeInput(value: string): DateOutcome {
  if (!(DATE_OUTCOMES as readonly string[]).includes(value)) throw new AppError("bad_request", "Choose an outcome.");
  return value as DateOutcome;
}

function hasAnyField(body: UpdateDateBody): boolean {
  return [body.label, body.dateOfDate, body.metVia, body.outcome, body.askedOn].some((value) => value !== undefined);
}

function checkTemplate(templateId: string, offer: LinkOffer): TemplateId {
  const allowed = allowedTemplates(offer).find((id) => id === templateId);
  if (!allowed) throw new AppError("bad_request", "That message doesn't fit this date. Use the suggested message or Link only.");
  return allowed;
}

/** A waiting date says the day the link opens; any other outcome gets no link until it changes. */
function offerNotOpen(offer: LinkOffer): AppError {
  if (offer.availableOn !== null) {
    return new AppError(
      "not_allowed_yet",
      `The feedback link opens ${NO_REPLY_WAIT_DAYS} days after the day you asked, if there's still no reply.`,
      { availableOn: offer.availableOn },
    );
  }
  return new AppError(
    "not_allowed_yet",
    "A feedback link is offered after a no, after a week with no reply, or when they end it.",
    { availableOn: null },
  );
}

/**
 * The cap counts link_created events, which outlive date deletion. When it is reached, the error says
 * when the next slot frees up: when enough of the oldest links in the window have aged out of it.
 */
async function checkLinkCap(db: Db, owner: DateOwner, now: Date, cap: number): Promise<void> {
  const made = await db
    .select({ createdAt: requesterEvents.createdAt })
    .from(requesterEvents)
    .where(linksMadeSince(owner.id, linkWindowStart(now)))
    .orderBy(asc(requesterEvents.createdAt));
  if (made.length < cap) return;
  const freesAt = addDays(made[made.length - cap]!.createdAt, LINK_WINDOW_DAYS);
  throw new AppError(
    "limit_reached",
    `You've made ${cap} feedback links in the last ${LINK_WINDOW_DAYS} days. You can make another once one of them is more than ${LINK_WINDOW_DAYS} days old.`,
    {
      retryAfterSeconds: Math.max(1, Math.ceil((freesAt.getTime() - now.getTime()) / 1000)),
      availableOn: dayIn(freesAt, owner.timeZone),
    },
  );
}

function linkWindowStart(now: Date): Date {
  return new Date(now.getTime() - LINK_WINDOW_DAYS * DAY_MS);
}

function linksMadeSince(userId: string, since: Date): SQL {
  return and(
    eq(requesterEvents.userId, userId),
    eq(requesterEvents.kind, "link_created"),
    gt(requesterEvents.createdAt, since),
  )!;
}

// ---------------------------------------------------------------------------
// Database steps
// ---------------------------------------------------------------------------

/**
 * Locks the requester's row for the link transaction and checks they may make links. Their status
 * is read fresh here rather than trusted from the session lookup, so a suspension that lands mid-
 * request still applies. "No key update" serializes link creation without blocking the foreign-key
 * checks of other writes that reference the user.
 */
async function lockLinkSender(db: Db, userId: string): Promise<DateOwner> {
  const [owner] = await db
    .select({ id: users.id, status: users.status, onboardedAt: users.onboardedAt, timeZone: users.timeZone })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
    .for("no key update");
  if (!owner) throw new AppError("unauthorized", "Please sign in.");
  if (owner.status !== "active") throw new AppError("forbidden", "Your account can't send feedback links right now.");
  if (owner.onboardedAt === null) {
    throw new AppError("forbidden", "Finish setting up your account first.", { reason: "onboarding_required" });
  }
  return { id: owner.id, timeZone: owner.timeZone };
}

/** The requester's own date, locked for the rest of the transaction; anything else is not found. */
async function lockOwnDate(db: Db, userId: string, dateId: string): Promise<DateRow> {
  if (!isUuid(dateId)) throw dateNotFound();
  const [row] = await db
    .select()
    .from(dates)
    .where(and(eq(dates.id, dateId), eq(dates.userId, userId)))
    .limit(1)
    .for("update");
  if (!row) throw dateNotFound();
  return row;
}

/** Whether the date has a link of any status; a date gets one link, ever. */
async function dateHasLink(db: Db, dateId: string): Promise<boolean> {
  const [row] = await db.select({ id: requests.id }).from(requests).where(eq(requests.dateId, dateId)).limit(1);
  return row !== undefined;
}

/**
 * Inserts the link. The one-link-per-date unique index is the last word if two creations ever got
 * past the row lock: the loser inserts nothing and gets the same conflict as a date that has a link.
 */
async function insertLink(
  db: Db,
  input: { date: DateRow; templateId: TemplateId; tokenHash: string; now: Date; expiresAt: Date },
): Promise<string> {
  const id = randomUUID();
  // The context is fixed now: the responder side reads it, never the date's later outcome.
  const context: ResponderContext = input.date.outcome === "ended" ? "ended_after_dates" : "single_date";
  const inserted = await db
    .insert(requests)
    .values({
      id,
      dateId: input.date.id,
      userId: input.date.userId,
      templateId: input.templateId,
      context,
      tokenHash: input.tokenHash,
      createdAt: input.now,
      expiresAt: input.expiresAt,
      status: "live",
      closedAt: null,
    })
    .onConflictDoNothing({ target: requests.dateId })
    .returning({ id: requests.id });
  if (inserted.length === 0) throw new AppError("conflict", LINK_ALREADY_MADE);
  return id;
}

function toColumnChanges(ctx: Pick<AppContext, "crypto">, dateId: string, patch: DatePatch, now: Date): DateChanges | null {
  const changes: DateChanges = {};
  if (patch.label !== undefined) changes.labelEnc = ctx.crypto.encrypt(patch.label, labelAad(dateId));
  if (patch.dateOfDate !== undefined) changes.dateOfDate = patch.dateOfDate;
  if (patch.metVia !== undefined) changes.metVia = patch.metVia;
  if (patch.outcome !== undefined) {
    changes.outcome = patch.outcome.outcome;
    changes.askedOn = patch.outcome.askedOn;
    changes.outcomeAt = now;
  }
  return Object.keys(changes).length > 0 ? changes : null;
}

async function requireSummary(
  ctx: Pick<AppContext, "db" | "clock" | "crypto">,
  user: DateOwner,
  dateId: string,
): Promise<DateSummary> {
  if (!isUuid(dateId)) throw dateNotFound();
  const [summary] = await readDateSummaries(ctx, user, { dateId });
  if (!summary) throw dateNotFound();
  return summary;
}

function dateNotFound(): AppError {
  return new AppError("not_found", "Date not found.");
}
