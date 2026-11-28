import { requireStaff } from "@/server/auth";
import { json, route } from "@/server/http";
import { getUserDetail } from "@/server/moderation";

/**
 * Staff: one requester account (spec: GET /api/admin/users/{id}, logged). Account facts, 30-day
 * counts and moderation history only: never a date label, anything a responder sent, or a report.
 */
export const GET = route<{ id: string }>("GET /api/admin/users/[id]", async (request, ctx, { id }) => {
  const staff = await requireStaff(ctx, request);
  return json({ user: await getUserDetail(ctx, staff, id) });
});
