import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { AppContext } from "../context";
import { hashToken } from "../crypto/tokens";
import { responses, themeItems } from "../db/schema";
import { AppError } from "../errors";
import { evaluatePacePattern } from "../moderation/rules";
import { refreshResponse } from "../responses/lifecycle";
import { QuickBody } from "@/lib/contracts";
import { QUICK_WHEN_OPTIONS, type Polarity, type ResponderContext, type Stage } from "@/lib/domain";
import { displayLine, kindForCode } from "@/lib/taxonomy";
import { claimDeviceResponse } from "./claim";
import { countResponderCall, linkNotActiveNow } from "./link";
import { findResponseInterview, loadResponderSession, type ResponderDevice } from "./session";

/**
 * The quick option (spec: Responder: quick option, Quick-option items). Each tap becomes one theme
 * item with no model involved; the "when" answer becomes the response's quick stage.
 *
 * What a device sees never depends on whose response it writes to: the pooled response, a shadow
 * response (another device answered first) and an excluded one (a safety report was filed on the
 * link) all store this device's taps, so its chat can refer to them, and the device gets the same
 * answer and the same next screen. Only the pooled response is ever pooled. Answers are validated before anything is claimed, so a refused send never takes the
 * link's pooled response.
 */

/** Offered only for a link made for an ending: on a single date the requester always asked, so they followed up. */
const ENDING_ONLY_CODES = new Set(["followup.none"]);

interface QuickPick {
  code: string;
  polarity: Polarity;
}

interface QuickAnswers {
  picks: QuickPick[];
  stage: Stage | null;
}

/**
 * POST /api/r/{token}/quick. Refuses (bad_request) unknown codes, a code in the wrong list, the same
 * code twice, more than 3 per list or no pick at all, and a "when" answer for a link made for an
 * ending; refuses (conflict) a second send from this device or a send after it started the chat.
 */
export async function submitQuick(ctx: AppContext, token: string, device: ResponderDevice, body: QuickBody): Promise<{ ok: true }> {
  await countResponderCall(ctx, hashToken(token), device);
  const { link, session } = await loadResponderSession(ctx, token, device);
  const answers = validateQuickAnswers(body, link.context);
  const { response } = await claimDeviceResponse(ctx, link, session, device);
  if (!(await saveQuickAnswers(ctx, response.id, answers))) throw await linkNotActiveNow(ctx, token);
  return { ok: true };
}

/** Checks the picks against the taxonomy and the link's context. Messages never repeat what was picked. */
function validateQuickAnswers(body: QuickBody, context: ResponderContext): QuickAnswers {
  const parsed = QuickBody.safeParse(body);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "(body)"))].join(", ");
    throw new AppError("bad_request", `Invalid request: ${fields}.`);
  }
  const { worked, didntWork, when } = parsed.data;
  const lists: [string[], Polarity][] = [
    [worked, "positive"],
    [didntWork, "negative"],
  ];
  const seen = new Set<string>();
  const picks: QuickPick[] = [];
  for (const [codes, polarity] of lists) {
    for (const code of codes) {
      if (!isOfferedPick(code, polarity, context)) throw new AppError("bad_request", "One of those options isn't available.");
      // The same code twice, or on both sides ("Good listener" and "Didn't seem to listen"), is refused.
      if (seen.has(code)) throw new AppError("bad_request", "Each option can be picked only once.");
      seen.add(code);
      picks.push({ code, polarity });
    }
  }
  return { picks, stage: stageForWhen(when, context) };
}

/** A pick is offered when the code has a display line on that side and fits the link's context. */
function isOfferedPick(code: string, polarity: Polarity, context: ResponderContext): boolean {
  if (displayLine(code, polarity) === null) return false;
  return context === "ended_after_dates" || !ENDING_ONLY_CODES.has(code);
}

/** The "when" question isn't asked for a link made for an ending, so an answer to it is refused there. */
function stageForWhen(when: string | null, context: ResponderContext): Stage | null {
  if (when === null) return null;
  if (context === "ended_after_dates") throw new AppError("bad_request", "The timing question isn't asked for this link.");
  const option = QUICK_WHEN_OPTIONS.find((candidate) => candidate.value === when);
  if (!option) throw new AppError("bad_request", "That timing answer isn't available.");
  return option.stage;
}

/**
 * Stores the send in one transaction, with the response row locked so a concurrent send from the
 * same device (or a safety report excluding the response) can't interleave with it. False, with
 * nothing stored, when the response was deleted meanwhile (the link closed, or this device left it).
 */
async function saveQuickAnswers(ctx: AppContext, responseId: string, answers: QuickAnswers): Promise<boolean> {
  const now = ctx.clock.now();
  return ctx.db.transaction(async (tx) => {
    const [row] = await tx.select().from(responses).where(eq(responses.id, responseId)).for("update");
    if (!row) return false;
    if (row.quickSubmittedAt !== null) throw new AppError("conflict", "You've already sent the quick option.");
    if (await findResponseInterview({ db: tx }, row.id)) {
      throw new AppError("conflict", "The quick option closes once the chat has started.");
    }

    // Shadow and excluded responses keep this device's taps too, exactly like a pooled one, so the
    // interviewer can refer to them and the device's chat is identical either way. They are never
    // pooled (refreshResponse never completes them), and the daily run deletes them once this
    // device's chat has ended or the link has closed (retention/maintenance.ts).
    await tx.update(responses).set({ quickSubmittedAt: now, quickStage: answers.stage }).where(eq(responses.id, row.id));
    if (answers.picks.length > 0) await tx.insert(themeItems).values(answers.picks.map((pick) => quickItem(row.id, pick, now)));
    await refreshResponse({ db: tx, clock: ctx.clock }, row.id);
    // Pace pattern (spec: Safety handling): only pooled answers count, so the check runs only for them.
    if (!row.isShadow && row.excludedReason === null) await evaluatePacePattern({ db: tx, clock: ctx.clock }, row.userId);
    return true;
  });
}

/** Spec: Quick-option items. Kind from the code's group, stage unspecified, specificity 1, confidence 1, no paraphrase. */
function quickItem(responseId: string, pick: QuickPick, now: Date): typeof themeItems.$inferInsert {
  return {
    id: randomUUID(),
    responseId,
    interviewId: null,
    source: "quick",
    code: pick.code,
    polarity: pick.polarity,
    kind: kindForCode(pick.code),
    stage: "unspecified",
    paraphraseEnc: null,
    paraphrasePurgeAfter: null,
    specificity: 1,
    confidence: 1,
    createdAt: now,
  };
}
