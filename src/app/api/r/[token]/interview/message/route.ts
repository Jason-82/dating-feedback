import { InterviewMessageBody } from "@/lib/contracts";
import { json, readJson, route } from "@/server/http";
import { submitAnswer } from "@/server/interview/service";
import { prepareInterviewTurn, readResponderDevice } from "@/server/responder";

/** Seconds the host lets one call run. A turn waits on the model: two attempts at most, each under LLM_INTERVIEW_TIMEOUT_MS. */
export const maxDuration = 60;

/**
 * POST /api/r/{token}/interview/message: one answer in, the next question or an ending out
 * (contract: InterviewTurnResponse). Typing "done" ends the chat; endKind tells the page which
 * fixed screen to show (thanks, the safety form, 988, or the under-18 message).
 */
export const POST = route<{ token: string }>("POST /api/r/[token]/interview/message", async (request, ctx, { token }) => {
  const { text } = await readJson(request, InterviewMessageBody);
  const device = readResponderDevice(request, token, ctx.config.clientIpHeader);
  const { participants } = await prepareInterviewTurn(ctx, token, device);
  return json(await submitAnswer(ctx, participants, text));
});
