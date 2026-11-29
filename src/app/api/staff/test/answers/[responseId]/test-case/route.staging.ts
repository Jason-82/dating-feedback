import { TestCaseCreateBody, type TestCaseCreateResponse } from "@/lib/contracts";
import { requireStaff } from "@/server/auth";
import { json, readJson, route } from "@/server/http";
import { saveTestCase } from "@/server/staging/ai/test-cases";

/**
 * Test environment, staff: saves an ended chat as a test case with what the AI should find, once the
 * founder confirms a tester wrote it. Reading the chat to copy it goes in the access log. 201 with
 * the new case's id. 404 anywhere else.
 */
export const POST = route(
  "POST /api/staff/test/answers/[responseId]/test-case",
  async (request, ctx, { responseId }: { responseId: string }) => {
    const staff = await requireStaff(ctx, request);
    const body = await readJson(request, TestCaseCreateBody);
    return json((await saveTestCase(ctx, staff, responseId, body)) satisfies TestCaseCreateResponse, { status: 201 });
  },
  { stagingOnly: true },
);
