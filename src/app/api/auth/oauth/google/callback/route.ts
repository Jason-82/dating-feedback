import { route } from "@/server/http";
import { finishOAuthSignIn, offeredProvider } from "../../_lib/sign-in";

/** GET /api/auth/oauth/google/callback: Google sends the browser back here with ?code&state (or ?error). */
export const GET = route("auth.oauth.google.callback", async (request, ctx) => {
  const provider = offeredProvider(ctx, "google");
  const query = new URL(request.url).searchParams;
  return finishOAuthSignIn(ctx, request, provider, {
    code: query.get("code"),
    state: query.get("state"),
    error: query.get("error"),
  });
});
