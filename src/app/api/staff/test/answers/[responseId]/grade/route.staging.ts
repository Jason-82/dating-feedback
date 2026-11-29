import { TestGradeBody, type TestGradeResponse } from "@/lib/contracts";
import { requireStaff } from "@/server/auth";
import { json, readJson, route } from "@/server/http";
import { saveGrade } from "@/server/staging/ai/grades";

/** Room for the longest notes (TEST_TOOLS.maxNotesChars) once JSON escapes them, with every mark and missed theme. */
const MAX_BODY_BYTES = 65_536;

/**
 * Test environment, staff: saves the founder's grading of one chat, whole (the answer page autosaves
 * every change). 404 anywhere else.
 */
export const PUT = route(
  "PUT /api/staff/test/answers/[responseId]/grade",
  async (request, ctx, { responseId }: { responseId: string }) => {
    const staff = await requireStaff(ctx, request);
    const body = await readJson(request, TestGradeBody, MAX_BODY_BYTES);
    return json({ grade: await saveGrade(ctx, staff, responseId, body) } satisfies TestGradeResponse);
  },
  { stagingOnly: true },
);
