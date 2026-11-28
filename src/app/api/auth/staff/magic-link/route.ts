import { MagicLinkBody } from "@/lib/contracts";
import { requestMagicLink } from "@/server/auth";
import { clientIp, json, readJson, route } from "@/server/http";

/**
 * Staff: email a console sign-in link (spec: POST /api/auth/staff/magic-link). The email is sent by
 * a background job, so the answer, and how long it takes, are the same whether or not the address
 * belongs to an active staff member; only a real one gets an email. The IP is used for the
 * in-memory rate limit only.
 */
export const POST = route("POST /api/auth/staff/magic-link", async (request, ctx) => {
  const { email } = await readJson(request, MagicLinkBody);
  await requestMagicLink(ctx, { email, purpose: "staff", ip: clientIp(request, ctx.config.clientIpHeader) });
  return json({ ok: true });
});
