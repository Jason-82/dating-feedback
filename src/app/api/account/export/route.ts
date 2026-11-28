import { exportAccount } from "@/server/account/export";
import { requireRequester } from "@/server/auth";
import { json, route } from "@/server/http";

/**
 * GET /api/account/export: the requester's own data as a JSON download (spec: Endpoints > export).
 * The service decides what is in it: the account, the date log with each link's dashboard status,
 * released reports and the all-time view; never responses, theme items or transcripts.
 */
export const GET = route("GET /api/account/export", async (request, ctx) => {
  const user = await requireRequester(ctx, request);
  return json(await exportAccount(ctx, user.id), {
    headers: { "Content-Disposition": 'attachment; filename="date-feedback-export.json"' },
  });
});
