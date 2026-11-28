import { route } from "@/server/http";
import { finishOAuthSignIn, offeredProvider, readFormFields } from "../../_lib/sign-in";

/**
 * POST /api/auth/oauth/apple/callback: Apple's response_mode=form_post is a cross-site form POST
 * from appleid.apple.com, so the same-origin check is skipped here. The state cookie (SameSite=None,
 * HttpOnly, scoped to this path) is the CSRF check instead: a forged post can't carry a state that
 * matches it. Only code, state and error are read; Apple's `user` and front-channel `id_token`
 * fields are ignored.
 */
export const POST = route(
  "auth.oauth.apple.callback",
  async (request, ctx) => {
    const provider = offeredProvider(ctx, "apple");
    const form = await readFormFields(request);
    return finishOAuthSignIn(ctx, request, provider, {
      code: form.get("code"),
      state: form.get("state"),
      error: form.get("error"),
    });
  },
  { skipOriginCheck: true },
);
