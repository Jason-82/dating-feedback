import { ConsentBody } from "@/lib/contracts";
import { json, readJson, route } from "@/server/http";
import { consentCookies, giveConsent, readResponderDevice } from "@/server/responder";

/**
 * POST /api/r/{token}/consent: this device's 18+ step (spec: Responder: landing). Answers
 * { ok: true } or { ended: "under_18" }. The resume cookie, the removal of an ended one and the
 * rb browser cookie each need their own Set-Cookie header, so they are appended one by one.
 * Nothing is set for under 18.
 */
export const POST = route<{ token: string }>("POST /api/r/[token]/consent", async (request, ctx, { token }) => {
  const body = await readJson(request, ConsentBody);
  const device = readResponderDevice(request, token, ctx.config.clientIpHeader);
  const outcome = await giveConsent(ctx, token, body, device);

  const base = json(outcome.result);
  const headers = new Headers(base.headers);
  for (const cookie of consentCookies(ctx, token, outcome, device.rbCookie)) headers.append("Set-Cookie", cookie);
  return new Response(base.body, { status: base.status, headers });
});
