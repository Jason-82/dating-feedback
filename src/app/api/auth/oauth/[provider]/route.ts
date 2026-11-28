import { beginOAuth } from "@/server/auth";
import { route } from "@/server/http";
import { offeredProvider, seeOther } from "../_lib/sign-in";

/**
 * GET /api/auth/oauth/{provider}: starts Sign in with Google or Apple. Sets the short-lived flow
 * cookies (state, nonce and, for Google, the PKCE verifier) and sends the browser to the provider.
 * Unknown or unconfigured providers are a 404. The login page links here with a plain <a>, never a
 * prefetching <Link>, since a prefetch would start a flow.
 */
export const GET = route<{ provider: string }>("auth.oauth.start", async (_request, ctx, { provider }) => {
  const { redirectUrl, setCookies } = beginOAuth(ctx, offeredProvider(ctx, provider));
  return seeOther(redirectUrl, setCookies);
});
