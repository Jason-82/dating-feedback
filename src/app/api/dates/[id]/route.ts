import { UpdateDateBody } from "@/lib/contracts";
import { requireRequester } from "@/server/auth";
import { deleteDate, getDate, updateDate } from "@/server/dates/service";
import { json, noContent, readJson, route } from "@/server/http";

/** One of the requester's dates. Another requester's date, or an unknown id, is 404. */

/** GET /api/dates/{id}: { date }. */
export const GET = route<{ id: string }>("GET /api/dates/[id]", async (request, ctx, { id }) => {
  const user = await requireRequester(ctx, request);
  return json({ date: await getDate(ctx, user, id) });
});

/**
 * PATCH /api/dates/{id}: the label, outcome or day asked (and the date or how they met, until the
 * date has a link). The outcome rules live in the service. { date }.
 */
export const PATCH = route<{ id: string }>("PATCH /api/dates/[id]", async (request, ctx, { id }) => {
  const user = await requireRequester(ctx, request);
  const body = await readJson(request, UpdateDateBody);
  return json({ date: await updateDate(ctx, user, id, body) });
});

/**
 * DELETE /api/dates/{id}: deletes the label and outcome and closes the link. Answers already sent
 * stay pooled, untied from the date. 204.
 */
export const DELETE = route<{ id: string }>("DELETE /api/dates/[id]", async (request, ctx, { id }) => {
  const user = await requireRequester(ctx, request);
  await deleteDate(ctx, user, id);
  return noContent();
});
