import { TestExperimentsBody, type TestExperimentsResponse } from "@/lib/contracts";
import { requireStaff } from "@/server/auth";
import { json, readJson, route } from "@/server/http";
import { experimentStatuses, startExperiments } from "@/server/staging/ai/experiments";

/**
 * Test environment, staff: where one chat's re-runs stand, for the answer page to poll. Codes and
 * times only, so it writes no access-log row. 404 anywhere else.
 */
export const GET = route(
  "GET /api/staff/test/answers/[responseId]/experiments",
  async (request, ctx, { responseId }: { responseId: string }) => {
    const staff = await requireStaff(ctx, request);
    return json((await experimentStatuses(ctx, staff, responseId)) satisfies TestExperimentsResponse);
  },
  { stagingOnly: true },
);

/**
 * Test environment, staff: re-runs the chat's extraction on the models and efforts asked for, in the
 * background (POST /api/staff/test/jobs runs them now). Never changes the chat's themes or any report.
 */
export const POST = route(
  "POST /api/staff/test/answers/[responseId]/experiments",
  async (request, ctx, { responseId }: { responseId: string }) => {
    const staff = await requireStaff(ctx, request);
    const body = await readJson(request, TestExperimentsBody);
    return json((await startExperiments(ctx, staff, responseId, body)) satisfies TestExperimentsResponse);
  },
  { stagingOnly: true },
);
