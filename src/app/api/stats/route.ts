import { requireRequester } from "@/server/auth";
import { getStats } from "@/server/dates/stats";
import { json, route } from "@/server/http";

/**
 * GET /api/stats: the yes rate from the requester's own log, the next release day and link usage.
 * Deliberately no count of responses (StatsResponse in src/lib/contracts.ts).
 */
export const GET = route("GET /api/stats", async (request, ctx) => {
  const user = await requireRequester(ctx, request);
  return json(await getStats(ctx, user));
});
