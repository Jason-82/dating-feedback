import { TestCaseUpdateBody, type TestCaseResponse } from "@/lib/contracts";
import { requireStaff } from "@/server/auth";
import { json, noContent, readJson, route } from "@/server/http";
import { deleteTestCase, updateTestCase } from "@/server/staging/ai/test-cases";

/** Notes of up to TEST_TOOLS.maxNotesChars characters and a full list of expected themes fit in this. */
const UPDATE_MAX_BYTES = 32_768;

/**
 * Test environment, staff: changes a test case's title, notes or expected themes ({ testCase }).
 * Nothing stored is re-scored. 404 anywhere else.
 */
export const PATCH = route(
  "PATCH /api/staff/test/cases/[caseId]",
  async (request, ctx, { caseId }: { caseId: string }) => {
    const staff = await requireStaff(ctx, request);
    const body = await readJson(request, TestCaseUpdateBody, UPDATE_MAX_BYTES);
    return json((await updateTestCase(ctx, staff, caseId, body)) satisfies TestCaseResponse);
  },
  { stagingOnly: true },
);

/**
 * Test environment, staff: deletes a test case for good, with its results, and any run left with
 * none. 204. 404 anywhere else.
 */
export const DELETE = route(
  "DELETE /api/staff/test/cases/[caseId]",
  async (request, ctx, { caseId }: { caseId: string }) => {
    const staff = await requireStaff(ctx, request);
    await deleteTestCase(ctx, staff, caseId);
    return noContent();
  },
  { stagingOnly: true },
);
