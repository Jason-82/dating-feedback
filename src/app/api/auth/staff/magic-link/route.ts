import { MagicLinkBody } from "@/lib/contracts";
import { requestMagicLink } from "@/server/auth";
import { clientIp, json, readJson, route } from "@/server/http";

/**
 * Staff: email a console sign-in link (spec: POST /api/auth/staff/magic-link). The answer is the
 * same whether or not the address belongs to an active staff member, and it never waits on the email
 * provider: a background job sends the link, and only a real staff member gets one. The IP is used
 * only for the rate limit, which stores a keyed hash of it.
 */
export const POST = route("POST /api/auth/staff/magic-link", async (request, ctx) => {
  const { email } = await readJson(request, MagicLinkBody);
  await requestMagicLink(ctx, { email, purpose: "staff", ip: clientIp(request, ctx.config.clientIpHeader) });
  return json({ ok: true });
});
