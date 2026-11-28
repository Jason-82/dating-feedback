import { requireRequester } from "@/server/auth";
import { json, route } from "@/server/http";
import { getAllTimeView } from "@/server/reports/read";

/**
 * GET /api/reports/all-time: the all-time view, or { allTime: null } before the first report
 * (AllTimeResponse). A static segment, so Next.js matches it before reports/[id].
 */
export const GET = route("GET /api/reports/all-time", async (request, ctx) => {
  const user = await requireRequester(ctx, request);
  return json(await getAllTimeView(ctx, user.id));
});
