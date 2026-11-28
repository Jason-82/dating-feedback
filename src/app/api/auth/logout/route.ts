import { SESSION_COOKIE, signOut, STAFF_SESSION_COOKIE } from "@/server/auth";
import { getCookie, route } from "@/server/http";

/**
 * POST /api/auth/logout: ends the session and clears its cookie (204). Safe when already signed
 * out. The spec gives requesters and staff this one endpoint, so a staff session the browser holds
 * ends too: on a shared device, "Sign out" should leave nothing signed in.
 */
export const POST = route("auth.logout", async (request, ctx) => {
  const headers = new Headers({ "Cache-Control": "no-store" });
  headers.append("Set-Cookie", await signOut(ctx, request, SESSION_COOKIE));
  if (getCookie(request, STAFF_SESSION_COOKIE) !== undefined) {
    headers.append("Set-Cookie", await signOut(ctx, request, STAFF_SESSION_COOKIE));
  }
  return new Response(null, { status: 204, headers });
});
