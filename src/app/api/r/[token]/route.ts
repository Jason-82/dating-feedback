import { json, route } from "@/server/http";
import { getResponderState, readResponderDevice } from "@/server/responder";

/**
 * GET /api/r/{token}: what the responder pages render (contract: ResponderState). Always 200:
 * unknown and malformed tokens answer exactly like closed links, and a device without this link's
 * resume cookie gets the same answer whatever has happened on the link.
 */
export const GET = route<{ token: string }>("GET /api/r/[token]", async (request, ctx, { token }) => {
  const device = readResponderDevice(request, token, ctx.config.clientIpHeader);
  return json(await getResponderState(ctx, token, device));
});
