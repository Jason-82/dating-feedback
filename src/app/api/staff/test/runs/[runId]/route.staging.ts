import type { TestRunResponse } from "@/lib/contracts";
import { requireStaff } from "@/server/auth";
import { json, route } from "@/server/http";
import { getTestRunBrief } from "@/server/staging/ai/test-case-runs";

/**
 * Test environment, staff: a run in counts only, for the run page to poll. Nothing in it is chat
 * content, so it writes no access-log row. 404 anywhere else.
 */
export const GET = route(
  "GET /api/staff/test/runs/[runId]",
  async (request, ctx, { runId }: { runId: string }) => {
    const staff = await requireStaff(ctx, request);
    return json((await getTestRunBrief(ctx, staff, runId)) satisfies TestRunResponse);
  },
  { stagingOnly: true },
);
