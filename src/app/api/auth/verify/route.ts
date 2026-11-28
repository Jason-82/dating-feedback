import { VerifyMagicLinkBody } from "@/lib/contracts";
import { SESSION_COOKIE, sessionCookie, verifyMagicLink } from "@/server/auth";
import { json, readJson, route } from "@/server/http";

/**
 * POST /api/auth/verify: exchanges a sign-in link's token for a session. The verify page sends it
 * only after a tap, so email scanners that open links can't use the link up. Unknown, used and
 * expired tokens all fail with the same safe message.
 */
export const POST = route("auth.verify", async (request, ctx) => {
  const { token } = await readJson(request, VerifyMagicLinkBody);
  const signIn = await verifyMagicLink(ctx, token, "requester");
  return json(
    { ok: true, next: signIn.next },
    { headers: { "Set-Cookie": sessionCookie(ctx, SESSION_COOKIE, signIn.sessionToken, signIn.sessionExpiresAt) } },
  );
});
