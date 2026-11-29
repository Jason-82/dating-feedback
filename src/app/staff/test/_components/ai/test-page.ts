import { notFound, redirect } from "next/navigation";
import type { StaffRow } from "@/server/auth";
import { isStaging } from "@/server/config";
import { getAppContext, type AppContext } from "@/server/context";
import { consoleReturnPath } from "../../../_components/return-path";
import { getSignedInStaff, STAFF_LOGIN_PATH } from "../../../_components/staff-page";

/** Server-only: the start of every AI testing tools page. */

/** Where the panel lives, for a path the sign-in page wouldn't take back. */
const TEST_PANEL_PATH = "/staff/test";

/**
 * The page's locks, before it reads anything. Outside the test environment it is a plain 404 for
 * everyone, before any session is looked at; a signed-out visitor goes to the staff sign-in page,
 * which brings them back to `path` afterwards (consoleReturnPath accepts these paths).
 */
export async function requireTestStaffPage(path: string): Promise<{ ctx: AppContext; staff: StaffRow }> {
  if (!isStaging((await getAppContext()).config)) notFound();
  const { ctx, staff } = await getSignedInStaff();
  if (!staff) redirect(`${STAFF_LOGIN_PATH}?next=${encodeURIComponent(consoleReturnPath(path) ?? TEST_PANEL_PATH)}`);
  return { ctx, staff };
}
