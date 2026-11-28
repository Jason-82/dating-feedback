import { createSession, STAFF_SESSION_COOKIE } from "@/server/auth";
import type { AppContext } from "@/server/context";
import { OffsetClock } from "@/server/staging";
import type { StagingTestContext } from "../helpers/context";
import { makeStaff } from "../helpers/fixtures";

/** Shared set-up for the test environment's tests (tests/staging). */

/** A staff member with a live console session, and the cookies a browser would send. */
export async function signedInStaff(ctx: AppContext, overrides: Parameters<typeof makeStaff>[1] = {}) {
  const staff = await makeStaff(ctx, overrides);
  const session = await createSession(ctx, { staffId: staff.id });
  return { staff, token: session.token, cookies: { [STAFF_SESSION_COOKIE]: session.token } };
}

/**
 * Another app instance over the same database: its own offset clock, with its own cached read,
 * running on the same real time. Everything else is shared, as on Vercel.
 */
export async function secondInstance(t: StagingTestContext): Promise<AppContext & { clock: OffsetClock }> {
  const clock = new OffsetClock(t.ctx.db, t.clock);
  await clock.refresh();
  return { ...t.ctx, clock };
}
