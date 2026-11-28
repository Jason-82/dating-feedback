import { MagicLinkBody } from "@/lib/contracts";
import { requestMagicLink } from "@/server/auth";
import { clientIp, json, readJson, route } from "@/server/http";

/**
 * POST /api/auth/magic-link: email a requester sign-in link (sign-up and sign-in are one flow).
 * Always answers { ok: true } when the request is accepted, whether or not an account exists,
 * so the answer can't be used to find out who has one. The per-network limit can still refuse.
 */
export const POST = route("auth.magic_link", async (request, ctx) => {
  const { email } = await readJson(request, MagicLinkBody);
  await requestMagicLink(ctx, { email, purpose: "requester", ip: clientIp(request, ctx.config.clientIpHeader) });
  return json({ ok: true });
});
