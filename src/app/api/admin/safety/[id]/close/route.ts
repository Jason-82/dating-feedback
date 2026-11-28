import { ResolveSafetyBody } from "@/lib/contracts";
import { requireStaff } from "@/server/auth";
import { json, readJson, route } from "@/server/http";
import { resolveSafetyReport } from "@/server/moderation";

/**
 * Staff: close a safety case (spec: POST /api/admin/safety/{id}/close). Its details and chat copy are
 * deleted in the same step. Closing doesn't act on the account; that is a separate moderation action.
 */
export const POST = route<{ id: string }>("POST /api/admin/safety/[id]/close", async (request, ctx, { id }) => {
  const staff = await requireStaff(ctx, request);
  const body = await readJson(request, ResolveSafetyBody);
  return json({ report: await resolveSafetyReport(ctx, staff, id, body) });
});
