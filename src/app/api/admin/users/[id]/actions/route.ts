import { ModerationActionBody } from "@/lib/contracts";
import { requireStaff } from "@/server/auth";
import { json, readJson, route } from "@/server/http";
import { applyModerationAction } from "@/server/moderation";

/** Staff: warn, suspend, unsuspend or ban an account, with a reason (spec: POST /api/admin/users/{id}/actions). */
export const POST = route<{ id: string }>("POST /api/admin/users/[id]/actions", async (request, ctx, { id }) => {
  const staff = await requireStaff(ctx, request);
  const body = await readJson(request, ModerationActionBody);
  return json({ result: await applyModerationAction(ctx, staff, id, body) });
});
