import { CreateDateBody } from "@/lib/contracts";
import { requireRequester } from "@/server/auth";
import { createDate, listDates } from "@/server/dates/service";
import { json, readJson, route } from "@/server/http";

/**
 * The requester's date log (spec: Endpoints, requester rows). Each date carries only the requester's
 * own record and, for a link, its status: never whether it was opened or answered.
 */

/** GET /api/dates: every date, newest date of the date first. */
export const GET = route("GET /api/dates", async (request, ctx) => {
  const user = await requireRequester(ctx, request);
  return json({ dates: await listDates(ctx, user) });
});

/** POST /api/dates: log a date, with or without an outcome. 201 { date }. */
export const POST = route("POST /api/dates", async (request, ctx) => {
  const user = await requireRequester(ctx, request);
  const body = await readJson(request, CreateDateBody);
  return json({ date: await createDate(ctx, user, body) }, { status: 201 });
});
