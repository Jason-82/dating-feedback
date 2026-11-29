import { TestRunCreateBody, type TestRunResponse } from "@/lib/contracts";
import { requireStaff } from "@/server/auth";
import { json, readJson, route } from "@/server/http";
import { startTestCaseRun } from "@/server/staging/ai/test-case-runs";

/**
 * Test environment, staff: starts a run of every test case (caseId null) or one, on a model and
 * effort, as background jobs. Refused while another run is going, or when the estimate has grown
 * past the one the founder confirmed. 201 with the run in counts only. 404 anywhere else.
 */
export const POST = route(
  "POST /api/staff/test/runs",
  async (request, ctx) => {
    const staff = await requireStaff(ctx, request);
    const body = await readJson(request, TestRunCreateBody);
    return json((await startTestCaseRun(ctx, staff, body)) satisfies TestRunResponse, { status: 201 });
  },
  { stagingOnly: true },
);
