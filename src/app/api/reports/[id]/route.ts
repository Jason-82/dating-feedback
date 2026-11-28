import { requireRequester } from "@/server/auth";
import { json, route } from "@/server/http";
import { getReport } from "@/server/reports/read";

/** GET /api/reports/{id}: one released report (ReportResponse). Another requester's report is 404. */
export const GET = route<{ id: string }>("GET /api/reports/[id]", async (request, ctx, { id }) => {
  const user = await requireRequester(ctx, request);
  return json(await getReport(ctx, user.id, id));
});
