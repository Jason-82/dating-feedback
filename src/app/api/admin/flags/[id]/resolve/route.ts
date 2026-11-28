import { requireStaff } from "@/server/auth";
import { json, route } from "@/server/http";
import { resolveFlag } from "@/server/moderation";

/** Staff: take an account out of review for one automatic rule (spec: POST /api/admin/flags/{id}/resolve). */
export const POST = route<{ id: string }>("POST /api/admin/flags/[id]/resolve", async (request, ctx, { id }) => {
  const staff = await requireStaff(ctx, request);
  return json({ flag: await resolveFlag(ctx, staff, id) });
});
