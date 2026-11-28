import type { z } from "zod";
import type { AppContext } from "../context";
import { AppError } from "../errors";
import { createSafetyReport } from "../moderation/safety";
import { ensureResponse, excludeResponse } from "../responses/lifecycle";
import { SafetyBody } from "@/lib/contracts";
import { countSafetyReport, isLinkOwner, lookupLink, ownerPreviewRefusal, type LinkRecord } from "./link";
import type { ResponderDevice } from "./session";

/**
 * The responder's "Report a safety concern" form (spec: Safety handling, Edge cases > Safety report).
 *
 * Safety goes to us, not the requester (core rule 8): the report goes to moderation, and the link's
 * pooled response is kept out of every report not yet released (created first if nobody has sent
 * anything yet, so nothing sent later through the link is pooled either). A response already in a
 * released report stays as it was, since removing it would show the requester that someone reported. Nothing the requester can see changes:
 * the link keeps its status. It works on live, expired and closed links while the token exists,
 * and needs no 18+ step, because a safety concern shouldn't wait on a consent screen.
 */

export type SafetyInput = z.infer<typeof SafetyBody>;

export async function fileSafetyReport(ctx: AppContext, token: string, device: ResponderDevice, body: SafetyInput): Promise<{ ok: true }> {
  // Only the safety limit applies here (5 per 24 hours per link and network, counted below): a
  // burst of other calls on the link must never block a safety report. Per network too, so nobody
  // on another network can tell from their own allowance that someone reported, or use theirs up.
  const { link } = await lookupLink(ctx, token);
  if (!link) throw new AppError("not_found", "This link doesn't exist.");
  if (await isLinkOwner(ctx, link, device.ownerSessionToken)) throw ownerPreviewRefusal();
  const report = parseSafetyReport(body);
  await countSafetyReport(ctx, link.tokenHash, device);

  // One transaction: a report is never filed without its exclusion, or the other way round. A
  // released response is never excluded (excludeResponse leaves it as released).
  await ctx.db.transaction(async (tx) => {
    const txCtx = { ...ctx, db: tx };
    await keepLinkOutOfReports(txCtx, link);
    await createSafetyReport(txCtx, {
      source: "form",
      requestId: link.requestId,
      userId: link.requesterId,
      category: report.category,
      details: report.details ?? null,
    });
  });
  return { ok: true };
}

/**
 * Excludes the link's pooled response, creating it if needed. A response already excluded for
 * another reason (self-harm, minor) keeps that reason; it is out of every report either way. A
 * response already in a released report stays as it was released, and the device's own taps stay
 * for its chat (excludeResponse).
 */
async function keepLinkOutOfReports(ctx: Pick<AppContext, "db" | "clock">, link: LinkRecord): Promise<void> {
  const pooled = await ensureResponse(ctx, { id: link.requestId, userId: link.requesterId });
  if (pooled.excludedReason === null) await excludeResponse(ctx, pooled.id, "safety");
}

/** Re-checks the body for callers that skipped the route's validation. Errors name fields, never content. */
function parseSafetyReport(body: SafetyInput): SafetyInput {
  const parsed = SafetyBody.safeParse(body);
  if (parsed.success) return parsed.data;
  const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "(body)"))].join(", ");
  throw new AppError("bad_request", `Invalid request: ${fields}.`);
}
