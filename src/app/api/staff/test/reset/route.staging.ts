import { TestResetBody, type TestResetResponse } from "@/lib/contracts";
import { requireStaff, sessionCookie, STAFF_SESSION_COOKIE } from "@/server/auth";
import { json, readJson, route } from "@/server/http";
import { resetTestEnvironment } from "@/server/staging";

/**
 * Test environment, staff, with the passcode again: deletes all its data but the staff accounts, the
 * taxonomy and the database's environment mark, and puts the clock back on real time. Every session
 * goes with the data, so the staff member who asked gets a fresh one here. 404 anywhere else.
 */
export const POST = route(
  "POST /api/staff/test/reset",
  async (request, ctx) => {
    const staff = await requireStaff(ctx, request);
    const { passcode } = await readJson(request, TestResetBody);
    const { session, clock } = await resetTestEnvironment(ctx, { passcode, staffId: staff.id });
    return json({ ok: true, clock } satisfies TestResetResponse, {
      headers: { "Set-Cookie": sessionCookie(ctx, STAFF_SESSION_COOKIE, session.token, session.expiresAt) },
    });
  },
  { stagingOnly: true },
);
