import { ReportFeedbackBody } from "@/lib/contracts";
import { requireRequester } from "@/server/auth";
import { json, readJson, route } from "@/server/http";
import { submitReportFeedback } from "@/server/reports/read";

/**
 * POST /api/reports/{id}/rating: the 1-to-5 rating and "Did this tell you something new?".
 * Returns the report with the saved answers (ReportResponse). Can be sent again to change them.
 */
export const POST = route<{ id: string }>("POST /api/reports/[id]/rating", async (request, ctx, { id }) => {
  const user = await requireRequester(ctx, request);
  const body = await readJson(request, ReportFeedbackBody);
  return json(await submitReportFeedback(ctx, user.id, id, body));
});
