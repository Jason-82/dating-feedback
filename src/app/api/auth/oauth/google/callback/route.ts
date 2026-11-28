import { route } from "@/server/http";
import { finishOAuthSignIn, offeredProvider } from "../../_lib/sign-in";

// A GET-only handler would otherwise be run once at build time to try to prerender it.
export const dynamic = "force-dynamic";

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
