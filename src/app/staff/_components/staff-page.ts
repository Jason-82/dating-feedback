import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getStaffForSession, STAFF_SESSION_COOKIE, type StaffRow } from "@/server/auth";
import { getAppContext, type AppContext } from "@/server/context";
import { requireUuid } from "@/server/moderation";

/** Server-only helpers for the staff console pages. */

export const STAFF_LOGIN_PATH = "/staff/login";
export const STAFF_HOME_PATH = "/staff";

/** The staff member signed in on this browser, or null (disabled staff and expired sessions read as signed out). */
export async function getSignedInStaff(): Promise<{ ctx: AppContext; staff: StaffRow | null }> {
  const ctx = await getAppContext();
  const token = (await cookies()).get(STAFF_SESSION_COOKIE)?.value;
  return { ctx, staff: await getStaffForSession(ctx, token) };
}

/**
 * Every console page starts here, before it reads anything. Layouts don't re-render on navigation,
 * so the check lives in each page rather than in a shared layout.
 */
export async function requireStaffPage(): Promise<{ ctx: AppContext; staff: StaffRow }> {
  const { ctx, staff } = await getSignedInStaff();
  if (!staff) redirect(STAFF_LOGIN_PATH);
  return { ctx, staff };
}

/** A route param that must be a row id; anything else is a 404, as the services treat it. */
export function idOrNotFound(raw: string): string {
  let id: string | null;
  try {
    id = requireUuid(raw);
  } catch {
    id = null;
  }
  if (id === null) notFound();
  return id;
}
