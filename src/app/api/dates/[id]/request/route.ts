import { CreateLinkBody } from "@/lib/contracts";
import { requireRequester } from "@/server/auth";
import { createFeedbackLink } from "@/server/dates/service";
import { json, readJson, route } from "@/server/http";

/**
 * POST /api/dates/{id}/request: makes the date's one feedback link with the chosen template.
 * 201 CreateLinkResponse. The URL holds the raw token, so this response is the only place it ever
 * appears: the server keeps a hash. Failed preconditions come back as the service's errors
 * (not_allowed_yet with availableOn, limit_reached with retryAfterSeconds and availableOn,
 * conflict, forbidden), so the date page can say which one failed.
 */
export const POST = route<{ id: string }>("POST /api/dates/[id]/request", async (request, ctx, { id }) => {
  const user = await requireRequester(ctx, request);
  const body = await readJson(request, CreateLinkBody);
  return json(await createFeedbackLink(ctx, user, id, body), { status: 201 });
});
