import { DeleteAccountBody, UpdateAccountBody } from "@/lib/contracts";
import { deleteAccount } from "@/server/account/delete";
import { getMe, updateProfile } from "@/server/account/profile";
import { clearSessionCookie, requireRequester, requireRequesterSession, SESSION_COOKIE } from "@/server/auth";
import { json, noContent, readJson, route } from "@/server/http";

/**
 * The signed-in requester's account. Open before onboarding is finished, like every account route.
 * GET is the app's keep-alive: it renews the sliding session and always sends the session cookie
 * with the server-side expiry, so the browser keeps the cookie as long as the server keeps the
 * session. PATCH doesn't renew, so a refused update can't slide the session without its cookie.
 *
 * DELETE removes the account and everything tied to it (spec: Edge cases > Requester deletes their
 * account); it needs { confirm: true } so a stray request can't do it.
 */

/** GET /api/account: MeResponse. */
export const GET = route("account.get", async (request, ctx) => {
  const { user, cookie } = await requireRequesterSession(ctx, request, { onboarded: false });
  return json({ user: await getMe(ctx, user.id) }, { headers: { "Set-Cookie": cookie } });
});

/** PATCH /api/account: change the first name, pronoun or time zone. Returns MeResponse. */
export const PATCH = route("account.update", async (request, ctx) => {
  const user = await requireRequester(ctx, request, { onboarded: false });
  const body = await readJson(request, UpdateAccountBody);
  return json({ user: await updateProfile(ctx, user.id, body) });
});

/** DELETE /api/account: deletes the account and its data, then clears the session cookie. 204. */
export const DELETE = route("account.delete", async (request, ctx) => {
  const user = await requireRequester(ctx, request, { onboarded: false });
  await readJson(request, DeleteAccountBody);
  await deleteAccount(ctx, user.id);
  // The session rows are already gone with the account; clear the browser's cookie too.
  return noContent({ "Set-Cookie": clearSessionCookie(ctx, SESSION_COOKIE) });
});

