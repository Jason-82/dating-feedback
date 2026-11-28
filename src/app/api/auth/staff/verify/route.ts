import { VerifyMagicLinkBody } from "@/lib/contracts";
import { sessionCookie, STAFF_SESSION_COOKIE, verifyMagicLink } from "@/server/auth";
import { readJson, route } from "@/server/http";
import { jsonWithCookies } from "../_lib/cookies";

/**
 * Staff: exchange a sign-in link's token for a console session (spec: POST /api/auth/staff/verify).
 * The verify page sends the token only after a tap, so an email scanner opening the link can't use
 * it up. Unknown, used, expired and requester tokens all get the same "expired" answer.
 */
export const POST = route("POST /api/auth/staff/verify", async (request, ctx) => {
  const { token } = await readJson(request, VerifyMagicLinkBody);
  const signIn = await verifyMagicLink(ctx, token, "staff");
  const cookie = sessionCookie(ctx, STAFF_SESSION_COOKIE, signIn.sessionToken, signIn.sessionExpiresAt);
  return jsonWithCookies({ ok: true, next: signIn.next }, [cookie]);
});
