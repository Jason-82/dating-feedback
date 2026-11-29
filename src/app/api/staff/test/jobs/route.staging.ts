import type { TestJobsResponse } from "@/lib/contracts";
import { requireStaff } from "@/server/auth";
import { json, route } from "@/server/http";
import { runDueWorkNow } from "@/server/staging";

/** Seconds the host gives the run; it keeps within RUN_NOW_LIMITS, under this. */
export const maxDuration = 300;

/**
 * Test environment, staff: "Run background jobs now". What a cron tick does, repeated until nothing
 * is due; answers with the counts. 404 anywhere else.
 */
export const POST = route(
  "POST /api/staff/test/jobs",
  async (request, ctx) => {
    await requireStaff(ctx, request);
    return json({ ran: await runDueWorkNow(ctx) } satisfies TestJobsResponse);
  },
  { stagingOnly: true },
);
