import { requireRequester } from "@/server/auth";
import { json, route } from "@/server/http";
import { listReports } from "@/server/reports/read";

/** GET /api/reports: the requester's released reports, newest first (ReportListResponse). */
export const GET = route("GET /api/reports", async (request, ctx) => {
  const user = await requireRequester(ctx, request);
  return json(await listReports(ctx, user.id));
});
