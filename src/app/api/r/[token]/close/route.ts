import { CloseBody } from "@/lib/contracts";
import { json, readJson, route } from "@/server/http";
import { clearResumeCookie, closeLink, readResponderDevice } from "@/server/responder";

/**
 * POST /api/r/{token}/close: "This wasn't me" (wrong_person) or "Don't contact me about this"
 * (stop), from any device, before or after the 18+ step. Either closes the link, so this device's
 * resume cookie has nothing left to resume and is removed.
 */
export const POST = route<{ token: string }>("POST /api/r/[token]/close", async (request, ctx, { token }) => {
  const { reason } = await readJson(request, CloseBody);
  const device = readResponderDevice(request, token, ctx.config.clientIpHeader);
  const result = await closeLink(ctx, token, device, reason);
  return json(result, { headers: { "Set-Cookie": clearResumeCookie(ctx, token) } });
});
