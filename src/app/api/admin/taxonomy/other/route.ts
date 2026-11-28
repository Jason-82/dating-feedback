import { requireStaff } from "@/server/auth";
import { json, route } from "@/server/http";
import { listOtherLabels } from "@/server/moderation";

/** Staff: the other.* labels to review for new taxonomy codes (spec: GET /api/admin/taxonomy/other, logged). */
export const GET = route("GET /api/admin/taxonomy/other", async (request, ctx) => {
  const staff = await requireStaff(ctx, request);
  return json(await listOtherLabels(ctx, staff));
});
