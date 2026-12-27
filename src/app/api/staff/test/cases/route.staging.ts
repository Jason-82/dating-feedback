import { TestCaseLoadBody, type TestCaseLoadResponse } from "@/lib/contracts";
import { TEST_TOOLS } from "@/lib/domain";
import { requireStaff } from "@/server/auth";
import { json, readJson, route } from "@/server/http";
import { loadWrittenCases } from "@/server/staging/ai/written-cases";

/**
 * Test environment, staff: loads the test set's written chats as test cases ({ files }, in the order
 * sent). 200 even when every file is refused: what's wrong with each is the answer. 404 anywhere else.
 */
export const POST = route(
  "POST /api/staff/test/cases",
  async (request, ctx) => {
    const staff = await requireStaff(ctx, request);
    const body = await readJson(request, TestCaseLoadBody, TEST_TOOLS.caseFiles.maxLoadBytes);
    return json((await loadWrittenCases(ctx, staff, body)) satisfies TestCaseLoadResponse);
  },
  { stagingOnly: true },
);
