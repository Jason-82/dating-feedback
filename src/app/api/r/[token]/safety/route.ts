import { SafetyBody } from "@/lib/contracts";
import { json, readJson, route } from "@/server/http";
import { fileSafetyReport, readResponderDevice } from "@/server/responder";

/**
 * POST /api/r/{token}/safety: the "Report a safety concern" form. Goes to moderation only and works
 * on live, expired and closed links while the token exists, with no 18+ step first.
 */
export const POST = route<{ token: string }>("POST /api/r/[token]/safety", async (request, ctx, { token }) => {
  const body = await readJson(request, SafetyBody);
  const device = readResponderDevice(request, token, ctx.config.clientIpHeader);
  return json(await fileSafetyReport(ctx, token, device, body));
});
