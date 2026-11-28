import { json, route } from "@/server/http";
import { endInterview } from "@/server/interview/service";
import { prepareInterviewTurn, readResponderDevice } from "@/server/responder";

/** Seconds the host lets one call run, as for every interview route (only an answer waits on the model). */
export const maxDuration = 60;

/** POST /api/r/{token}/interview/end: the responder tapped End. Returns the fixed closing message. */
export const POST = route<{ token: string }>("POST /api/r/[token]/interview/end", async (request, ctx, { token }) => {
  const device = readResponderDevice(request, token, ctx.config.clientIpHeader);
  const { participants } = await prepareInterviewTurn(ctx, token, device);
  return json(await endInterview(ctx, participants));
});
