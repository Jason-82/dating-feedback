import { MagicLinkBody, type MagicLinkResponse } from "@/lib/contracts";
import { requestMagicLink } from "@/server/auth";
import { clientIp, json, readJson, route } from "@/server/http";

/**
 * POST /api/auth/magic-link: email a requester sign-in link (sign-up and sign-in are one flow).
 * Always answers { ok: true } when the request is accepted, whether or not an account exists,
 * so the answer can't be used to find out who has one. The per-network limit can still refuse.
 * In the test environment, the right passcode adds the link itself (testSignIn); any other request
 * gets the same { ok: true }. `next`, a requester page to land on, goes into the link when it is an
 * allowed one and is otherwise ignored, with the same answer.
 */
export const POST = route("auth.magic_link", async (request, ctx) => {
  const { email, passcode, next } = await readJson(request, MagicLinkBody);
  const ip = clientIp(request, ctx.config.clientIpHeader);
  const testSignIn = await requestMagicLink(ctx, { email, purpose: "requester", ip, passcode, next });
  return json((testSignIn ? { ok: true, testSignIn } : { ok: true }) satisfies MagicLinkResponse);
});
