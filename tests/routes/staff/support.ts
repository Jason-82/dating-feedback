import { eq } from "drizzle-orm";
import type { ChatMessage } from "@/lib/contracts";
import type { SafetyCategory } from "@/lib/domain";
import { createSession, SESSION_COOKIE, STAFF_SESSION_COOKIE } from "@/server/auth";
import { safetyReports, staffAccessLog, staffUsers } from "@/server/db/schema";
import { createSafetyReport, type SafetySource } from "@/server/moderation";
import type { TestContext } from "../../helpers/context";
import { makeStaff, makeUser } from "../../helpers/fixtures";

/** Shared set-up for the staff console route tests. */

export const EVIL_ORIGIN = "https://evil.example";

export const CASE_DETAILS = "He kept pushing me to go back to his place after I said no.";
export const CASE_TRANSCRIPT: ChatMessage[] = [
  { role: "interviewer", text: "What was the best part of the date?" },
  { role: "responder", text: "Dinner was fine, but he wouldn't take no for an answer in the car." },
];

/**
 * Files a safety report through the shared service, as the responder and interview modules do, so
 * the safety_report flag is raised too. `at` backdates it.
 */
export async function fileSafetyReport(
  t: TestContext,
  input: {
    userId: string | null;
    at?: Date;
    source?: SafetySource;
    category?: SafetyCategory | "unspecified";
    details?: string | null;
    transcript?: ChatMessage[] | null;
  },
): Promise<string> {
  const now = t.clock.now();
  if (input.at) t.clock.set(input.at);
  try {
    const { id } = await createSafetyReport(t.ctx, {
      requestId: null,
      userId: input.userId,
      source: input.source ?? "interviewer_flag",
      category: input.category ?? "pressure_or_coercion",
      details: input.details === undefined ? CASE_DETAILS : input.details,
      transcript: input.transcript === undefined ? CASE_TRANSCRIPT : input.transcript,
    });
    return id;
  } finally {
    t.clock.set(now);
  }
}

export async function storedCase(t: TestContext, id: string) {
  const [row] = await t.ctx.db.select().from(safetyReports).where(eq(safetyReports.id, id));
  if (!row) throw new Error("No such safety report");
  return row;
}

/** A staff member with a live console session, and the cookies a browser would send. */
export async function signedInStaff(t: TestContext, overrides: Parameters<typeof makeStaff>[1] = {}) {
  const staff = await makeStaff(t.ctx, overrides);
  const session = await createSession(t.ctx, { staffId: staff.id });
  return { staff, token: session.token, cookies: { [STAFF_SESSION_COOKIE]: session.token } };
}

/** A requester with a live session (the requester cookie). */
export async function signedInRequester(t: TestContext) {
  const user = await makeUser(t.ctx);
  const session = await createSession(t.ctx, { userId: user.id });
  return { user, token: session.token, cookies: { [SESSION_COOKIE]: session.token } };
}

export async function disableStaff(t: TestContext, staffId: string): Promise<void> {
  await t.ctx.db.update(staffUsers).set({ disabledAt: t.clock.now() }).where(eq(staffUsers.id, staffId));
}

export async function accessLog(t: TestContext) {
  return t.ctx.db.select().from(staffAccessLog);
}

export interface ParsedSetCookie {
  name: string;
  value: string;
  /** Attribute names lower-cased; flags (HttpOnly, Secure) map to true. */
  attributes: Record<string, string | true>;
}

export function parseSetCookie(header: string): ParsedSetCookie {
  const [pair = "", ...rest] = header.split(";").map((part) => part.trim());
  const eqAt = pair.indexOf("=");
  const attributes: Record<string, string | true> = {};
  for (const part of rest) {
    const idx = part.indexOf("=");
    if (idx === -1) attributes[part.toLowerCase()] = true;
    else attributes[part.slice(0, idx).toLowerCase()] = part.slice(idx + 1);
  }
  return { name: pair.slice(0, eqAt), value: decodeURIComponent(pair.slice(eqAt + 1)), attributes };
}

/** The raw token from a sign-in email's link fragment (`#t=`). */
export function tokenFromEmailText(text: string | undefined): string {
  const match = text ? /#t=([A-Za-z0-9_-]+)/.exec(text) : null;
  if (!match?.[1]) throw new Error("No sign-in link in the email");
  return match[1];
}
