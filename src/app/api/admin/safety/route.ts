import { requireStaff } from "@/server/auth";
import { json, route } from "@/server/http";
import { getSafetyQueue } from "@/server/moderation";

/**
 * Staff: the safety queue (spec: GET /api/admin/safety). Open cases oldest first and the accounts an
 * automatic rule put in review. Ids, categories and times only: case content needs a logged view.
 */
export const GET = route("GET /api/admin/safety", async (request, ctx) => {
  await requireStaff(ctx, request);
  return json(await getSafetyQueue(ctx));
});
