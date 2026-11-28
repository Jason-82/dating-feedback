import { json, route } from "@/server/http";
import { startInterview } from "@/server/interview/service";
import { prepareInterviewStart, readResponderDevice } from "@/server/responder";

/** Seconds the host lets one call run, as for every interview route (only an answer waits on the model). */
export const maxDuration = 60;

/**
 * POST /api/r/{token}/interview: starts this device's chat (once). Returns the fixed opening and the
 * first question (contract: InterviewTurnResponse). The chat is written to this device's own
 * response, so another device's chat is never touched.
 */
export const POST = route<{ token: string }>("POST /api/r/[token]/interview", async (request, ctx, { token }) => {
  const device = readResponderDevice(request, token, ctx.config.clientIpHeader);
  const { participants } = await prepareInterviewStart(ctx, token, device);
  return json(await startInterview(ctx, participants));
});
