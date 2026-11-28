import { z } from "zod";
import { requireStaff } from "@/server/auth";
import { AppError } from "@/server/errors";
import { json, route } from "@/server/http";
import { getMetrics } from "@/server/moderation";

/**
 * `?since=`: an ISO date (read as UTC midnight) or an ISO date-time with an offset. Local to this
 * route until src/lib/contracts.ts has a metrics query schema.
 */
const MetricsSince = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

/** Staff: gate and tracked metrics, all time or since a date (spec: GET /api/admin/metrics). Aggregates only. */
export const GET = route("GET /api/admin/metrics", async (request, ctx) => {
  await requireStaff(ctx, request);
  const since = parseSince(new URL(request.url).searchParams.get("since"));
  return json(await getMetrics(ctx, { since }));
});

/** An empty value (a cleared date field) means all time. */
function parseSince(raw: string | null): Date | null {
  if (raw === null || raw === "") return null;
  const parsed = MetricsSince.safeParse(raw);
  if (!parsed.success) throw new AppError("bad_request", "Invalid request: since.");
  return new Date(parsed.data);
}
