import { signOut, STAFF_SESSION_COOKIE } from "@/server/auth";
import { route } from "@/server/http";
import { jsonWithCookies } from "../_lib/cookies";

/** Staff: end the console session in this browser. Safe to call when already signed out. */
export const POST = route("POST /api/auth/staff/logout", async (request, ctx) => {
  const clearedCookie = await signOut(ctx, request, STAFF_SESSION_COOKIE);
  return jsonWithCookies({ ok: true }, [clearedCookie]);
});
