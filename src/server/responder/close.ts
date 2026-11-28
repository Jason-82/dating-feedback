import { and, eq, gt } from "drizzle-orm";
import type { z } from "zod";
import type { AppContext } from "../context";
import { hashToken } from "../crypto/tokens";
import { requests } from "../db/schema";
import { AppError } from "../errors";
import { closeInterviewsForLink } from "../interview/service";
import { recordStop, recordWrongPerson } from "../moderation/rules";
import type { CloseBody } from "@/lib/contracts";
import { countResponderCall, linkNotActive, requireLiveLink, type LiveLink } from "./link";
import { deleteDeviceData, findDeviceSession, type ResponderDevice, type ResponderSessionRow } from "./session";

/**
 * "This wasn't me" and "Don't contact me about this" (spec: Edge cases). Both work from any device
 * while the link is live, before or after the 18+ step, and both close the link for everyone. They
 * are the only responder actions the requester sees (as the link's status).
 *
 * - wrong_person deletes what this device sent (its response, pooled or shadow, with theme items
 *   and interview) and its session. Nothing from any other device is touched.
 * - stop keeps everything already sent in the pool and records the stop for the review rule.
 */

export type CloseReason = z.infer<typeof CloseBody>["reason"];

export async function closeLink(ctx: AppContext, token: string, device: ResponderDevice, reason: CloseReason): Promise<{ ok: true }> {
  await countResponderCall(ctx, hashToken(token), device);
  if (reason !== "wrong_person" && reason !== "stop") throw new AppError("bad_request", "Invalid request: reason.");
  const link = await requireLiveLink(ctx, token, device.ownerSessionToken);
  if (reason === "wrong_person") {
    await closeAsWrongPerson(ctx, link, await findDeviceSession(ctx, link, device.resumeToken));
  } else {
    await closeAsStopped(ctx, link);
  }
  // Spec: an interview in progress ends as if End was tapped and goes to extraction. The interview
  // service opens its own transactions, so this runs after the close has committed.
  await closeInterviewsForLink(ctx, link.requestId);
  ctx.logger.info("responder_link_closed", { request_id: link.requestId, reason });
  return { ok: true };
}

async function closeAsWrongPerson(ctx: AppContext, link: LiveLink, session: ResponderSessionRow | null): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    await markClosed({ db: tx }, ctx.clock.now(), link, "wrong_person");
    if (session) await deleteDeviceData({ db: tx }, session.id);
    // Wrong-person marks count toward the review rule with Stops (spec: Edge cases > Review rule).
    await recordWrongPerson({ db: tx, clock: ctx.clock }, link.requesterId);
  });
}

/** The stop and its event commit together, so a stop can never escape the review rule. */
async function closeAsStopped(ctx: AppContext, link: LiveLink): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    await markClosed({ db: tx }, ctx.clock.now(), link, "stopped");
    await recordStop({ db: tx, clock: ctx.clock }, link.requesterId);
  });
}

/** Closes the link only if it is still live, so two closes racing each other can't both win. */
async function markClosed(
  ctx: Pick<AppContext, "db">,
  now: Date,
  link: LiveLink,
  status: "stopped" | "wrong_person",
): Promise<void> {
  const closed = await ctx.db
    .update(requests)
    .set({ status, closedAt: now })
    .where(and(eq(requests.id, link.requestId), eq(requests.status, "live"), gt(requests.expiresAt, now)))
    .returning({ id: requests.id });
  if (closed.length === 0) throw linkNotActive();
}
