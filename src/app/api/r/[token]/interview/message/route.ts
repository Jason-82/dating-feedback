import { InterviewMessageBody } from "@/lib/contracts";
import { json, readJson, route } from "@/server/http";
import { submitAnswer } from "@/server/interview/service";
import { prepareInterviewTurn, readResponderDevice } from "@/server/responder";

/**
 * Seconds the host lets one call run. A turn waits on the model for two attempts at most, each cut off
 * at LLM_INTERVIEW_TIMEOUT_MS (25 s at most, config.ts; the SDK adds no retries of its own for a
 * turn), so even two timeouts leave time to answer with the script's question.
 */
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
