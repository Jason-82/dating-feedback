import { StaffReasonBody } from "@/lib/contracts";
import { requireStaff } from "@/server/auth";
import { json, readJson, route } from "@/server/http";
import { viewSafetyReport } from "@/server/moderation";

/**
 * Staff: read one safety case, its details and chat copy (spec: POST /api/admin/safety/{id}/view).
 * A reason is required, and the read is written to the staff access log before anything is decrypted.
 */
export const POST = route<{ id: string }>("POST /api/admin/safety/[id]/view", async (request, ctx, { id }) => {
  const staff = await requireStaff(ctx, request);
  const { reason } = await readJson(request, StaffReasonBody);
  return json({ report: await viewSafetyReport(ctx, staff, id, reason) });
});
