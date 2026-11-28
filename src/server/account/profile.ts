import { eq, sql } from "drizzle-orm";
import type { z } from "zod";
import type { MeResponse, OnboardingBody, UpdateAccountBody } from "@/lib/contracts";
import { PRONOUNS, USER_STATUSES, type Pronoun, type UserStatus } from "@/lib/domain";
import type { UserRow } from "../auth/sessions";
import type { AppContext } from "../context";
import { users } from "../db/schema";
import { AppError } from "../errors";
import { effectiveTimeZone } from "../dates/today";

/**
 * The requester's own profile: what /api/me returns, onboarding (18+, first name, pronoun), and
 * later edits. The first name and pronoun are the only requester details a responder ever sees.
 */

export type MeUser = MeResponse["user"];
export type OnboardingInput = z.infer<typeof OnboardingBody>;
export type UpdateProfileInput = z.infer<typeof UpdateAccountBody>;

/** Matches the users_first_name_check constraint (counted in code points, like Postgres char_length). */
export const FIRST_NAME_MAX_CHARS = 40;

export const FIRST_NAME_RULES_MESSAGE =
  "Use letters for your first name. Spaces, apostrophes, periods and hyphens are fine; numbers, links and email addresses aren't.";

/** Starts with a letter (any script); then letters, combining marks, spaces, apostrophes, periods, hyphens. */
const FIRST_NAME_PATTERN = /^\p{L}[\p{L}\p{M} '’.‐-]*$/u;
/**
 * A period followed by two or more letters reads as a domain ("x.com", "bit.ly"). Initials and
 * abbreviations ("A.J.", "St. John", "Jr.") never have one.
 */
const DOMAIN_LIKE = /\.[\p{L}\p{M}]{2,}/u;

export async function getMe(ctx: AppContext, userId: string): Promise<MeUser> {
  const [row] = await ctx.db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!row) throw accountNotFound();
  return toMe(row);
}

/**
 * Records the 18+ confirmation, first name and pronoun, and marks onboarding done. Repeatable: a
 * second call updates the name and pronoun and keeps the original confirmation and onboarding times.
 */
export async function completeOnboarding(ctx: AppContext, userId: string, body: OnboardingInput): Promise<MeUser> {
  // The contract already demands `true`; checked again because this is the adults-only gate (core rule 9).
  if (body.ageConfirmed !== true) throw new AppError("bad_request", "Please confirm you're 18 or older.");
  const firstName = normalizeFirstName(body.firstName);
  const pronoun = parsePronoun(body.pronoun);
  const now = ctx.clock.now();
  const [row] = await ctx.db
    .update(users)
    .set({
      firstName,
      pronoun,
      // The requester's days (7-day wait, stats window) are counted in this zone; unknown zones fall back to UTC.
      ...(body.timeZone !== undefined ? { timeZone: effectiveTimeZone(body.timeZone) } : {}),
      ageConfirmedAt: sql`coalesce(${users.ageConfirmedAt}, ${now})`,
      onboardedAt: sql`coalesce(${users.onboardedAt}, ${now})`,
    })
    .where(eq(users.id, userId))
    .returning();
  if (!row) throw accountNotFound();
  return toMe(row);
}

/** Changes the first name and/or pronoun responders see, or the time zone the requester's days are counted in. */
export async function updateProfile(ctx: AppContext, userId: string, body: UpdateProfileInput): Promise<MeUser> {
  const changes: { firstName?: string; pronoun?: Pronoun; timeZone?: string } = {};
  if (body.firstName !== undefined) changes.firstName = normalizeFirstName(body.firstName);
  if (body.pronoun !== undefined) changes.pronoun = parsePronoun(body.pronoun);
  if (body.timeZone !== undefined) changes.timeZone = effectiveTimeZone(body.timeZone);
  if (Object.keys(changes).length === 0) throw new AppError("bad_request", "Nothing to update.");

  const [row] = await ctx.db.update(users).set(changes).where(eq(users.id, userId)).returning();
  if (!row) throw accountNotFound();
  return toMe(row);
}

/**
 * The first name goes in front of responders ("[First name] asked for anonymous feedback"), so it
 * must not be usable to carry a phone number, link or email address. NFKC folds look-alike forms
 * first (fullwidth digits, styled or circled letters, a fullwidth "@"), so they can't slip past the
 * checks; runs of spaces collapse to one. Throws bad_request, without echoing the input.
 */
export function normalizeFirstName(raw: string): string {
  const name = raw.normalize("NFKC").trim().replace(/ {2,}/g, " ");
  const length = [...name].length;
  const acceptable = length >= 1 && length <= FIRST_NAME_MAX_CHARS && FIRST_NAME_PATTERN.test(name) && !DOMAIN_LIKE.test(name);
  if (!acceptable) throw new AppError("bad_request", FIRST_NAME_RULES_MESSAGE);
  return name;
}

function parsePronoun(value: string): Pronoun {
  if (!isPronoun(value)) throw new AppError("bad_request", "Choose he, she or they.");
  return value;
}

function toMe(user: UserRow): MeUser {
  return {
    email: user.email,
    firstName: user.firstName,
    pronoun: isPronoun(user.pronoun) ? user.pronoun : null,
    onboarded: user.onboardedAt !== null,
    plan: user.plan,
    status: parseStatus(user.status),
  };
}

function isPronoun(value: string | null): value is Pronoun {
  return value !== null && (PRONOUNS as readonly string[]).includes(value);
}

/** The column has a CHECK constraint, so anything else means the schema and code have drifted apart. */
function parseStatus(value: string): UserStatus {
  if (!(USER_STATUSES as readonly string[]).includes(value)) throw new Error("Unexpected user status in database");
  return value as UserStatus;
}

function accountNotFound(): AppError {
  return new AppError("not_found", "Account not found.");
}
