import { beginOAuth } from "@/server/auth";
import { route } from "@/server/http";
import { offeredProvider, seeOther } from "../_lib/sign-in";

/**
 * GET /api/auth/oauth/{provider}: starts Sign in with Google or Apple. Sets the short-lived flow
 * cookies (state, nonce, for Google the PKCE verifier, and the page to land on when `?next=` names
 * an allowed requester page) and sends the browser to the provider. Unknown or unconfigured
 * providers are a 404. The login page reaches it with a GET form, never a prefetching <Link>, since
 * a prefetch would start a flow.
 */
export const GET = route<{ provider: string }>("auth.oauth.start", async (request, ctx, { provider }) => {
  const offered = offeredProvider(ctx, provider);
  const next = new URL(request.url).searchParams.get("next");
  const { redirectUrl, setCookies } = beginOAuth(ctx, offered, { next });
  return seeOther(redirectUrl, setCookies);
});
