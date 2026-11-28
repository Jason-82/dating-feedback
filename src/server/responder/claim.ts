import type { AppContext } from "../context";
import { hashToken } from "../crypto/tokens";
import { AppError } from "../errors";
import type { InterviewParticipants } from "../interview/service";
import { FAST_ANSWER_MS, recordFastAnswer } from "../moderation/rules";
import { claimResponseForSession, findSessionResponse, type ResponseRow } from "../responses/lifecycle";
import { groupResponse } from "./grouping";
import { countResponderCall, type LinkRecord } from "./link";
import { findResponseInterview, loadResponderSession, type DeviceSignals, type ResponderDevice, type ResponderSessionRow } from "./session";

/**
 * Which response a device writes to. The first device on a link to send anything (the quick option
 * or starting the interview) owns the link's pooled response; every other device gets a shadow
 * response that works the same for it but is never pooled (responses/lifecycle.ts). The moment a
 * link's pooled response is created is when the self-answering defenses run.
 */

export interface DeviceClaim {
  response: ResponseRow;
  /** Internal only: never returned to the device, whose screens are the same either way. */
  isShadow: boolean;
}

/**
 * What the interview engine needs for one device: the participants with this device's response,
 * so its chat is written to its own response (pooled or shadow) and never to another device's.
 */
export type DeviceInterviewParticipants = InterviewParticipants & { responseId: string };

export interface InterviewDevice {
  participants: DeviceInterviewParticipants;
  responseId: string;
  isShadow: boolean;
}

/**
 * Claims this device's response on the link. Counts one call against the caller's budget on the
 * link, so a route that already called requireResponderSession should use prepareInterviewStart instead.
 */
export async function claimForDevice(
  ctx: AppContext,
  link: LinkRecord,
  session: ResponderSessionRow,
  signals: DeviceSignals = {},
): Promise<DeviceClaim> {
  await countResponderCall(ctx, link.tokenHash, signals);
  return claimDeviceResponse(ctx, link, session, signals);
}

/**
 * For POST /api/r/{token}/interview: this device's session, its claimed response and the
 * participants, in one counted call. Refuses a second start from the same device.
 */
export async function prepareInterviewStart(ctx: AppContext, token: string, device: ResponderDevice = {}): Promise<InterviewDevice> {
  await countResponderCall(ctx, hashToken(token), device);
  const { link, session, participants } = await loadResponderSession(ctx, token, device);
  const { response } = await claimDeviceResponse(ctx, link, session, device);
  if (await findResponseInterview(ctx, response.id)) throw new AppError("conflict", "You've already started the chat.");
  return interviewDevice(participants, response);
}

/**
 * For the interview message and end routes: like prepareInterviewStart, but never claims a
 * response, so a device can't take the link's pooled response without starting the chat.
 */
export async function prepareInterviewTurn(ctx: AppContext, token: string, device: ResponderDevice = {}): Promise<InterviewDevice> {
  await countResponderCall(ctx, hashToken(token), device);
  const { session, participants } = await loadResponderSession(ctx, token, device);
  const response = await findSessionResponse(ctx, session.id);
  if (!response || !(await findResponseInterview(ctx, response.id))) throw new AppError("conflict", "Start the chat first.");
  return interviewDevice(participants, response);
}

/** claimForDevice without counting a call (for entry points that already counted one). */
export async function claimDeviceResponse(
  ctx: AppContext,
  link: LinkRecord,
  session: ResponderSessionRow,
  signals: DeviceSignals,
): Promise<DeviceClaim> {
  if (session.requestId !== link.requestId) throw new Error("Responder session belongs to another link");
  const { response, isNewPooled } = await claimResponseForSession(ctx, { id: link.requestId, userId: link.requesterId }, session.id);
  if (isNewPooled) await runSelfAnsweringChecks(ctx, link, response.id, signals);
  return { response, isShadow: response.isShadow };
}

/**
 * A link answered within minutes of being made is recorded for review (moderation/rules.ts), and
 * the same browser or network answering several of the requester's links is grouped as one responder.
 */
async function runSelfAnsweringChecks(ctx: AppContext, link: LinkRecord, responseId: string, signals: DeviceSignals): Promise<void> {
  if (ctx.clock.now().getTime() - link.createdAt.getTime() < FAST_ANSWER_MS) await recordFastAnswer(ctx, link.requesterId);
  await groupResponse(ctx, { requesterId: link.requesterId, responseId, rbCookie: signals.rbCookie, ip: signals.ip });
}

function interviewDevice(participants: InterviewParticipants, response: ResponseRow): InterviewDevice {
  return {
    participants: { ...participants, responseId: response.id },
    responseId: response.id,
    isShadow: response.isShadow,
  };
}
