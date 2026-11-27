import { randomUUID } from "node:crypto";
import type { AppContext } from "../context";
import { addDays } from "../clock";
import { safetyReports } from "../db/schema";
import { RETENTION, type SafetyCategory } from "@/lib/domain";
import type { ChatMessage } from "@/lib/contracts";
import { raiseModerationFlag } from "./rules";

/**
 * Safety goes to us, not the requester (core rule 8). Every path that detects or receives a safety
 * concern calls this: the responder's form, the interviewer's flag, the keyword screen and the
 * extraction pass. One report in 30 days puts the requester in the moderation queue (spec: Edge cases).
 *
 * The report holds its own encrypted copy of what moderation needs (the form details and, for a
 * flagged interview, a transcript snapshot), so the case survives if the requester deletes the date.
 * That content is deleted when the case closes, and in any case after 90 days.
 */
export type SafetySource = "form" | "interviewer_flag" | "extraction_flag" | "keyword_screen";

export async function createSafetyReport(
  ctx: Pick<AppContext, "db" | "clock" | "crypto" | "logger">,
  input: {
    requestId: string | null;
    /** The requester the report concerns. */
    userId: string | null;
    source: SafetySource;
    category: SafetyCategory | "unspecified";
    details?: string | null;
    transcript?: ChatMessage[] | null;
  },
): Promise<{ id: string }> {
  const id = randomUUID();
  const now = ctx.clock.now();
  const details = input.details?.trim() ? input.details.trim() : null;
  await ctx.db.insert(safetyReports).values({
    id,
    requestId: input.requestId,
    userId: input.userId,
    source: input.source,
    category: input.category,
    detailsEnc: details ? ctx.crypto.encrypt(details, { table: "safety_reports", column: "details", id }) : null,
    transcriptEnc:
      input.transcript && input.transcript.length > 0
        ? ctx.crypto.encryptJson(input.transcript, { table: "safety_reports", column: "transcript", id })
        : null,
    status: "open",
    createdAt: now,
    contentPurgeAfter: addDays(now, RETENTION.safetyTranscriptMaxDays),
  });
  if (input.userId) await raiseModerationFlag(ctx, input.userId, "safety_report");
  ctx.logger.info("safety_report_created", { safety_report_id: id, source: input.source });
  return { id };
}
