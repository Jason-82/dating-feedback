import { randomUUID } from "node:crypto";
import { and, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import { TEST_TOOLS } from "@/lib/domain";
import { addDays, realNow, type Clock } from "../../clock";
import type { AppConfig } from "../../config";
import type { FieldCrypto } from "../../crypto/fields";
import type { Db } from "../../db/client";
import { interviews, testExperiments, testExtractionAttempts, testGrades, testInterviewSteps, testLlmCalls } from "../../db/schema";
import { recordedCallOf, type LlmClient } from "../../llm/types";
import { errorFields, type Logger } from "../../logger";
import type { TestRecorder } from "../../test-recorder";
import { attemptRowFromEvent, callLogRow, sealStepReplies } from "./codecs";

/**
 * What the test environment records about the AI as the app runs (final design 5.2): for each
 * interviewer line after a model call, whose words it is and why; every attempt of the app's own
 * extraction, its reply and what the value rules kept and dropped; and a content-free log of every
 * model call. Loaded only in the test environment, by dynamic import from context.ts.
 *
 * - Both hold the app's own database handle and are called only outside transactions: the services
 *   record after their transaction commits, and model calls never run inside one (on PGlite a write
 *   on the outer handle while a transaction is open waits forever).
 * - What a chat left here goes the first job tick after its transcript does, whatever deleted it
 *   (purgeExpired), and the call log after TEST_TOOLS.callLogDays of real time.
 * - Content goes only into _enc columns (codecs.ts); nothing here logs any of it.
 */

export interface TestRecorderDeps {
  config: Pick<AppConfig, "staging">;
  db: Db;
  clock: Clock;
  crypto: FieldCrypto;
  logger: Logger;
}

export function createTestRecorder(deps: TestRecorderDeps): TestRecorder {
  if (!deps.config.staging) throw new Error("The AI testing tools' recorder runs only in the test environment.");
  return {
    async interviewStep(event) {
      const id = randomUUID();
      await deps.db
        .insert(testInterviewSteps)
        .values({
          id,
          interviewId: event.interviewId,
          entryIndex: event.entryIndex,
          decision: event.decision,
          replaced: event.replaced,
          attempts: event.attempts,
          repliesEnc: sealStepReplies(deps.crypto, id, event.rejectedReplies),
          createdAt: deps.clock.now(),
        })
        .onConflictDoNothing();
    },
    async extractionAttempt(event) {
      await deps.db.insert(testExtractionAttempts).values(attemptRowFromEvent(deps.crypto, event, { id: randomUUID(), createdAt: deps.clock.now() }));
    },
    purgeExpired: () => purgeExpired(deps),
  };
}

/**
 * Deletes what the tools recorded about every chat whose transcript is gone (its steps, attempts and
 * re-runs), clears the grading notes on those chats (the grade's codes stay), and deletes the model-call
 * log past its days. Each delete runs whether or not another failed; a failure is left for the next tick.
 */
async function purgeExpired(deps: TestRecorderDeps): Promise<void> {
  const transcriptGone = () => deps.db.select({ id: interviews.id }).from(interviews).where(isNull(interviews.transcriptEnc));
  const counts = { steps: 0, attempts: 0, experiments: 0, grade_notes: 0, calls: 0 };
  const purge = async (what: keyof typeof counts, work: () => Promise<{ id: string }[]>) => {
    try {
      counts[what] = (await work()).length;
    } catch (error) {
      deps.logger.warn("test_artifacts_purge_failed", { what, ...errorFields(error) });
    }
  };

  await purge("steps", () =>
    deps.db.delete(testInterviewSteps).where(inArray(testInterviewSteps.interviewId, transcriptGone())).returning({ id: testInterviewSteps.id }),
  );
  await purge("attempts", () =>
    deps.db.delete(testExtractionAttempts).where(inArray(testExtractionAttempts.interviewId, transcriptGone())).returning({ id: testExtractionAttempts.id }),
  );
  await purge("experiments", () =>
    deps.db.delete(testExperiments).where(inArray(testExperiments.interviewId, transcriptGone())).returning({ id: testExperiments.id }),
  );
  await purge("grade_notes", () =>
    deps.db
      .update(testGrades)
      .set({ notesEnc: null })
      .where(and(isNotNull(testGrades.notesEnc), inArray(testGrades.interviewId, transcriptGone())))
      .returning({ id: testGrades.id }),
  );
  // Real time: a jump of the test clock never shortens or lengthens the log's days.
  await purge("calls", () =>
    deps.db
      .delete(testLlmCalls)
      .where(lte(testLlmCalls.calledAt, addDays(realNow(deps.clock), -TEST_TOOLS.callLogDays)))
      .returning({ id: testLlmCalls.id }),
  );

  if (Object.values(counts).some((count) => count > 0)) deps.logger.info("test_artifacts_purged", counts);
}

/**
 * Logs every call `llm` makes in test_llm_calls once it returns: its purpose, the model asked and the
 * one that answered, how it went and its token counts (decision 6). Never the request's prompts or
 * the reply's text, and no id of a person or a chat. A failed insert is logged and the result is
 * returned as it came.
 */
export function withCallLog(llm: LlmClient, deps: { db: Db; clock: Clock; logger: Logger }): LlmClient {
  return {
    async completeJson(request) {
      const result = await llm.completeJson(request);
      try {
        // The text is dropped here, before anything is built from the call.
        const call = { ...recordedCallOf(result), text: null };
        await deps.db.insert(testLlmCalls).values(callLogRow({ purpose: request.purpose, model: request.model, effort: request.effort }, call, realNow(deps.clock)));
      } catch (error) {
        deps.logger.warn("test_call_log_failed", errorFields(error));
      }
      return result;
    },
  };
}
