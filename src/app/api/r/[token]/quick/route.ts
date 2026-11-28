import { QuickBody } from "@/lib/contracts";
import { json, readJson, route } from "@/server/http";
import { readResponderDevice, submitQuick } from "@/server/responder";

/**
 * POST /api/r/{token}/quick: the quick option's taps (spec: Responder: quick option). The answer is
 * { ok: true } whether this device's taps are pooled or not, so the device can't tell.
 */
export const POST = route<{ token: string }>("POST /api/r/[token]/quick", async (request, ctx, { token }) => {
  const body = await readJson(request, QuickBody);
  const device = readResponderDevice(request, token, ctx.config.clientIpHeader);
  return json(await submitQuick(ctx, token, device, body));
});
