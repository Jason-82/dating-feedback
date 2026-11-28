import { UpdateAccountBody } from "@/lib/contracts";
import { getMe, updateProfile } from "@/server/account/profile";
import { requireRequesterSession } from "@/server/auth";
import { json, readJson, route } from "@/server/http";

/**
 * The signed-in requester's account. Open before onboarding is finished, like every account route.
 * Both methods pass on the renewed session cookie when the request slid the session, so the
 * browser keeps the cookie as long as the server keeps the session.
 *
 * Only GET and PATCH live here. DELETE /api/account is added by the account-data owner, in a
 * separate handler file re-exported from this one.
 */

/** GET /api/account: MeResponse. */
export const GET = route("account.get", async (request, ctx) => {
  const { user, refreshedCookie } = await requireRequesterSession(ctx, request, { onboarded: false });
  return json({ user: await getMe(ctx, user.id) }, withCookie(refreshedCookie));
});

/** PATCH /api/account: change the first name, pronoun or time zone. Returns MeResponse. */
export const PATCH = route("account.update", async (request, ctx) => {
  const { user, refreshedCookie } = await requireRequesterSession(ctx, request, { onboarded: false });
  const body = await readJson(request, UpdateAccountBody);
  return json({ user: await updateProfile(ctx, user.id, body) }, withCookie(refreshedCookie));
});

function withCookie(setCookie: string | null): { headers?: Record<string, string> } {
  return setCookie ? { headers: { "Set-Cookie": setCookie } } : {};
}
