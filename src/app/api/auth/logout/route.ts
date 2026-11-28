import { SESSION_COOKIE, signOut } from "@/server/auth";
import { noContent, route } from "@/server/http";

/**
 * POST /api/auth/logout: ends the requester session and clears its cookie (204). Safe when already
 * signed out. Staff sign out of the console at /api/auth/staff/logout, so the two never end each other.
 */
export const POST = route("auth.logout", async (request, ctx) => {
  return noContent({ "Set-Cookie": await signOut(ctx, request, SESSION_COOKIE) });
});
