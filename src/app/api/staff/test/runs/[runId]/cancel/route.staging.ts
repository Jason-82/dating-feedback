import type { TestRunResponse } from "@/lib/contracts";
import { requireStaff } from "@/server/auth";
import { json, route } from "@/server/http";
import { cancelTestRun } from "@/server/staging/ai/test-case-runs";

/**
 * Test environment, staff: cancels a run's cases that haven't started; ones already running may
 * finish and are kept. Takes no body. { run } in counts only. 404 anywhere else.
 */
export const POST = route(
  "POST /api/staff/test/runs/[runId]/cancel",
  async (request, ctx, { runId }: { runId: string }) => {
    const staff = await requireStaff(ctx, request);
    return json((await cancelTestRun(ctx, staff, runId)) satisfies TestRunResponse);
  },
  { stagingOnly: true },
);
