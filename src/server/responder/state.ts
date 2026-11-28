import type { AppContext } from "../context";
import { hashToken } from "../crypto/tokens";
import { decryptTranscript, visibleMessages } from "../interview/transcript";
import { errorFields } from "../logger";
import { findSessionResponse } from "../responses/lifecycle";
import type { ChatMessage, ResponderState } from "@/lib/contracts";
import { CONSENT_VERSION } from "@/lib/copy";
import { countResponderCall, isLinkOwner, lookupLink, type LiveLink } from "./link";
import { findDeviceSession, findResponseInterview, type InterviewRow, type ResponderDevice } from "./session";

/**
 * GET /api/r/{token}: what the responder pages render (contract: ResponderState).
 *
 * Everything in a live answer comes from the link record, its requester and its date, fixed when the
 * link was made, except `session`, which describes only THIS device's own progress, found through
 * its own resume cookie. A device without that cookie (or in the owner's preview) always gets
 * `session: null`, so the answer is the same whatever has happened on any other device. So is a
 * refusal: the call counts against the caller's own network's budget on the link (link.ts).
 */

type LiveState = Extract<ResponderState, { state: "live" }>;
type DeviceProgress = NonNullable<LiveState["session"]>;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export async function getResponderState(ctx: AppContext, token: string, device: ResponderDevice = {}): Promise<ResponderState> {
  await countResponderCall(ctx, hashToken(token), device);
  const resolved = await lookupLink(ctx, token);
  if (resolved.status !== "live") return resolved.status === "expired" ? { state: "expired" } : { state: "closed" };

  const link = resolved.link;
  const preview = await isLinkOwner(ctx, link, device.ownerSessionToken);
  return {
    state: "live",
    firstName: link.firstName,
    pronoun: link.pronoun,
    dateLabel: formatDateLabel(link.dateOfDate),
    context: link.context,
    expiresAt: link.expiresAt.toISOString(),
    consentVersion: CONSENT_VERSION,
    preview,
    // The owner's preview never shows progress: nothing is saved in preview, whatever cookie the browser holds.
    session: preview ? null : await deviceProgress(ctx, link, device.resumeToken),
  };
}

/** "Nov 21" for 2026-11-21. The date of the date is a calendar date, so no time zone can shift it. */
export function formatDateLabel(dateOfDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateOfDate);
  const month = match ? MONTHS[Number(match[2]) - 1] : undefined;
  if (!match || !month) return dateOfDate;
  return `${month} ${Number(match[3])}`;
}

/**
 * Where this device is: the choice (nothing sent), quick sent, the chat with its messages so far,
 * or the chat ended. Read through this device's own response only.
 */
async function deviceProgress(ctx: AppContext, link: LiveLink, resumeToken: string | undefined): Promise<DeviceProgress | null> {
  const session = await findDeviceSession(ctx, link, resumeToken);
  if (!session) return null;
  const response = await findSessionResponse(ctx, session.id);
  if (!response) return { quickSubmitted: false, interview: "none" };

  const quickSubmitted = response.quickSubmittedAt !== null;
  const interview = await findResponseInterview(ctx, response.id);
  // A chat that ended on signs of a minor may be deleted; it still counts as ended, so it isn't offered again.
  if (!interview) return { quickSubmitted, interview: response.excludedReason === "minor" ? "ended" : "none" };
  if (interview.endedAt !== null) return { quickSubmitted, interview: "ended" };
  return { quickSubmitted, interview: "active", messages: chatSoFar(ctx, interview) };
}

/** The chat as this device saw it, to resume after a reload. An unreadable transcript resumes empty rather than failing the page. */
function chatSoFar(ctx: Pick<AppContext, "crypto" | "logger">, interview: InterviewRow): ChatMessage[] {
  try {
    return visibleMessages(decryptTranscript(ctx.crypto, interview.id, interview.transcriptEnc));
  } catch (error) {
    ctx.logger.warn("responder_transcript_unreadable", { interview_id: interview.id, ...errorFields(error) });
    return [];
  }
}
