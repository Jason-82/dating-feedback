import { TestClockJumpBody, type TestClockJumpResponse } from "@/lib/contracts";
import { getStaff, requireStaff } from "@/server/auth";
import { json, readJson, route } from "@/server/http";
import { jumpTestClock, testClockState } from "@/server/staging";

/** Seconds the host gives a jump: it runs the work that came due, within RUN_NOW_LIMITS, under this. */
export const maxDuration = 300;

/** Test environment, staff: the test time and how far ahead of real time it runs. 404 anywhere else. */
export const GET = route(
  "GET /api/staff/test/clock",
  async (request, ctx) => {
    await requireStaff(ctx, request);
    return json({ clock: testClockState(ctx) });
  },
  { stagingOnly: true },
);

/**
 * Test environment, staff: moves the test clock forward (a day, a week, to the next report release,
 * or to a chosen time) and runs the work that came due. 404 anywhere else. Staff sessions follow the
 * test clock too, so a jump past 12 hours ends this one: `signedOut` tells the panel.
 */
export const POST = route(
  "POST /api/staff/test/clock",
  async (request, ctx) => {
    await requireStaff(ctx, request);
    const jump = await readJson(request, TestClockJumpBody);
    const { clock, ran } = await jumpTestClock(ctx, jump);
    const signedOut = (await getStaff(ctx, request)) === null;
    return json({ clock, ran, signedOut } satisfies TestClockJumpResponse);
  },
  { stagingOnly: true },
);
