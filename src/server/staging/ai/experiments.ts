import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { TestExperimentsBody, type TestExperimentStatus, type TestExperimentsResponse } from "@/lib/contracts";
import {
  LLM_CONFIG_PROBLEMS,
  TEST_EXPERIMENT_FAILURES,
  TEST_EXPERIMENT_STATUSES,
  TEST_TOOLS,
  TEST_WAITING_REASONS,
  type LlmConfigProblem,
  type LlmEffort,
  type TestExperimentFailure,
  type TestExperimentStatusCode,
  type TestWaitingReason,
} from "@/lib/domain";
import type { AppContext } from "../../context";
import { interviews, responses, testExperiments } from "../../db/schema";
import { conflict, notFound } from "../../errors";
import { parseBody, requireUuid, type StaffActor } from "../../moderation/access-log";
import { assertTestToolsCaller } from "./guard";
import { modelLabel, requireCatalogEffort, requireCatalogModel } from "./models";
import { enqueueTestExtraction } from "./runs";

/**
 * Re-runs of one chat's extraction on other models and efforts (final design 5.5, decision 7). One
 * request is one batch: its re-runs and the one background job that runs them are created in the same
 * transaction, and the run engine (runs.ts) does the rest, writing only test_* tables. A re-run never
 * changes the chat's themes, its response or any report. They need the chat's transcript, and go with
 * it (G4), so a deleted chat can't be re-run: saving it as a test case is how to keep one.
 */

export type ExperimentRow = typeof testExperiments.$inferSelect;

/** Still waiting for the run engine, or being run by it. */
const UNFINISHED = ["queued", "running"];

export async function startExperiments(
  ctx: AppContext,
  staff: StaffActor,
  responseId: string,
  body: TestExperimentsBody,
): Promise<TestExperimentsResponse> {
  assertTestToolsCaller(ctx, staff);
  const id = requireUuid(responseId);
  const runs = wantedRuns(parseBody(TestExperimentsBody, body));
  const queued = await inTransaction(ctx, async (tx) => {
    const interviewId = await lockRerunnableChat(tx, id);
    const [waiting] = await tx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(testExperiments)
      .where(and(eq(testExperiments.interviewId, interviewId), inArray(testExperiments.status, UNFINISHED)));
    if (Number(waiting?.n ?? 0) + runs.length > TEST_TOOLS.experimentsQueuedPerAnswer) {
      throw conflict(`At most ${TEST_TOOLS.experimentsQueuedPerAnswer} re-runs of a chat can wait at once. Let these finish first.`);
    }
    const batchId = randomUUID();
    const now = tx.clock.now();
    await tx.db.insert(testExperiments).values(
      runs.map((run) => ({ id: randomUUID(), interviewId, batchId, model: run.model, effort: run.effort, requestedByStaffId: staff.id, createdAt: now })),
    );
    await enqueueTestExtraction(tx, { target: "experiments", id: batchId });
    return { interviewId, batchId };
  });
  ctx.logger.info("test_experiments_queued", { interview_id: queued.interviewId, batch_id: queued.batchId, runs: runs.length });
  return { experiments: await statusesOf(ctx, queued.interviewId) };
}

/**
 * Where the chat's re-runs stand, newest first: codes and times only, for the page to poll, so it
 * writes no access-log row. Nothing once the chat's transcript is gone (they go with it).
 */
export async function experimentStatuses(ctx: AppContext, staff: StaffActor, responseId: string): Promise<TestExperimentsResponse> {
  assertTestToolsCaller(ctx, staff);
  const id = requireUuid(responseId);
  const [row] = await ctx.db
    .select({ interviewId: interviews.id, transcriptPresent: sql<boolean>`${interviews.transcriptEnc} is not null` })
    .from(responses)
    .leftJoin(interviews, eq(interviews.responseId, responses.id))
    .where(eq(responses.id, id));
  if (!row) throw notFound();
  if (row.interviewId === null || !row.transcriptPresent) return { experiments: [] };
  return { experiments: await statusesOf(ctx, row.interviewId) };
}

/** One re-run's status, as the page and the poll show it. */
export function experimentStatusOf(row: ExperimentRow): TestExperimentStatus {
  return {
    id: row.id,
    batchId: row.batchId,
    model: row.model,
    modelLabel: modelLabel(row.model),
    // The columns are checked against these lists.
    effort: row.effort as LlmEffort,
    status: (TEST_EXPERIMENT_STATUSES as readonly string[]).includes(row.status) ? (row.status as TestExperimentStatusCode) : "failed",
    waiting: listed<TestWaitingReason>(row.waiting, TEST_WAITING_REASONS),
    failure: listed<TestExperimentFailure>(row.failure, TEST_EXPERIMENT_FAILURES),
    configProblem: listed<LlmConfigProblem>(row.configProblem, LLM_CONFIG_PROBLEMS),
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

/** The chat's re-runs, newest first. */
export async function experimentRowsOf(ctx: Pick<AppContext, "db">, interviewId: string): Promise<ExperimentRow[]> {
  return ctx.db
    .select()
    .from(testExperiments)
    .where(eq(testExperiments.interviewId, interviewId))
    .orderBy(desc(testExperiments.createdAt), desc(testExperiments.id));
}

async function statusesOf(ctx: Pick<AppContext, "db">, interviewId: string): Promise<TestExperimentStatus[]> {
  return (await experimentRowsOf(ctx, interviewId)).map(experimentStatusOf);
}

/** Catalog models and efforts only, each pair once, in the order asked (the body allows experimentsPerRequest). */
function wantedRuns(body: TestExperimentsBody): { model: string; effort: LlmEffort }[] {
  const seen = new Set<string>();
  const runs: { model: string; effort: LlmEffort }[] = [];
  for (const run of body.runs) {
    const model = requireCatalogModel(run.model).id;
    const effort = requireCatalogEffort(run.effort);
    const key = `${model}|${effort}`;
    if (seen.has(key)) continue;
    seen.add(key);
    runs.push({ model, effort });
  }
  return runs;
}

/**
 * The response's chat, which must have ended and still have its transcript. Its row is locked until
 * the transaction ends, so two requests at once count each other's re-runs against the cap, and the
 * transcript can't go between this check and the insert. Nothing on it is written.
 */
async function lockRerunnableChat(tx: AppContext, responseId: string): Promise<string> {
  const [response] = await tx.db.select({ id: responses.id }).from(responses).where(eq(responses.id, responseId));
  if (!response) throw notFound();
  const [chat] = await tx.db
    .select({ id: interviews.id, endedAt: interviews.endedAt, transcriptPresent: sql<boolean>`${interviews.transcriptEnc} is not null` })
    .from(interviews)
    .where(eq(interviews.responseId, responseId))
    .for("update");
  if (!chat) throw conflict("This answer has no chat to re-run.");
  if (chat.endedAt === null) throw conflict("Re-run a chat once it has ended.");
  if (!chat.transcriptPresent) throw conflict("This chat's transcript is gone, so it can't be re-run. Save chats you want to keep as test cases.");
  return chat.id;
}

function listed<T extends string>(value: string | null, list: readonly string[]): T | null {
  return value !== null && list.includes(value) ? (value as T) : null;
}

/** One transaction whose context's db is the transaction: everything inside uses it, never the outer handle. */
function inTransaction<T>(ctx: AppContext, work: (tx: AppContext) => Promise<T>): Promise<T> {
  return ctx.db.transaction((db) => work({ ...ctx, db }));
}
