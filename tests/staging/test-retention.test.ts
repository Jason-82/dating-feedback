import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { DAY_MS, MINUTE_MS } from "@/server/clock";
import { deleteAccount } from "@/server/account/delete";
import {
  interviews,
  responses,
  testCaseResults,
  testCaseRuns,
  testExperiments,
  testExtractionAttempts,
  testGrades,
  testInterviewSteps,
  testLlmCalls,
  testOutbox,
  testSettings,
} from "@/server/db/schema";
import { endInterview, startInterview, submitAnswer } from "@/server/interview/service";
import { deleteDeviceData } from "@/server/responder/session";
import { purgeDueTranscripts, purgeShortLivedRows, runDailyMaintenance } from "@/server/retention/maintenance";
import { emptyTestTablesOutsideTestEnvironment } from "@/server/retention/test-tables";
import { jumpTestClock } from "@/server/staging";
import { openGradeNotes, sealGradeNotes } from "@/server/staging/ai/codecs";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { makeResponderSession } from "../helpers/fixtures";
import { makeEndedInterview } from "../extraction/helpers";
import {
  answerChat,
  emptyCounts,
  interviewerReply,
  interviewOf,
  makeChatLink,
  scriptedInterviewer,
  seedTestCase,
  testTableCounts,
  type AiTestContext,
} from "./ai-support";

/**
 * How long what the AI testing tools record lives (final design 1.3, guardrails G4 and G10): what a
 * chat left goes the first job tick after its transcript does, whatever deleted it, and a jump of the
 * test clock never deletes it; the content-free call log lasts 14 days of real time; grading notes go
 * with the transcript and the grade stays. Everywhere but the test environment, every test table is
 * emptied daily.
 */

async function artifactsOf(s: AiTestContext, interviewId: string) {
  const [steps, attempts, experiments, grades] = await Promise.all([
    s.ctx.db.select().from(testInterviewSteps).where(eq(testInterviewSteps.interviewId, interviewId)),
    s.ctx.db.select().from(testExtractionAttempts).where(eq(testExtractionAttempts.interviewId, interviewId)),
    s.ctx.db.select().from(testExperiments).where(eq(testExperiments.interviewId, interviewId)),
    s.ctx.db.select().from(testGrades).where(eq(testGrades.interviewId, interviewId)),
  ]);
  return { steps: steps.length, attempts: attempts.length, experiments: experiments.length, grades };
}

/** A re-run (with one attempt of its own) and a grade with notes, beside what the recorder kept. */
async function addExperimentAndGrade(s: AiTestContext, interviewId: string): Promise<string> {
  const now = s.ctx.clock.now();
  const experimentId = randomUUID();
  await s.ctx.db.insert(testExperiments).values({ id: experimentId, interviewId, batchId: randomUUID(), model: "m", effort: "low", status: "done", createdAt: now });
  await s.ctx.db.insert(testExtractionAttempts).values({
    id: randomUUID(),
    interviewId,
    experimentId,
    runId: randomUUID(),
    attempt: 1,
    model: "m",
    effort: "low",
    extractionVersion: "extraction-v1",
    promptFingerprint: "abc",
    promptChars: 10,
    outcome: "not_json",
    latencyMs: 1,
    createdAt: now,
  });
  const gradeId = randomUUID();
  await s.ctx.db.insert(testGrades).values({
    id: gradeId,
    interviewId,
    verdict: "good",
    notesEnc: sealGradeNotes(s.ctx.crypto, gradeId, "The AI missed the lateness."),
    createdAt: now,
    updatedAt: now,
  });
  return gradeId;
}

describe("what the AI testing tools keep about a chat", () => {
  let s: StagingTestContext;
  beforeAll(async () => {
    s = await createStagingTestContext();
  });
  beforeEach(async () => {
    await s.reset();
  });
  afterAll(async () => {
    await s.close();
  });

  it("goes the first tick after the transcript's 14 real days are up; the grade stays without its notes", async () => {
    const chat = await answerChat(s);
    const gradeId = await addExperimentAndGrade(s, chat.interviewId);
    const before = await artifactsOf(s, chat.interviewId);
    expect(before).toMatchObject({ steps: 3, attempts: 2, experiments: 1 });

    // A tick while the transcript is there takes nothing.
    await purgeShortLivedRows(s.ctx);
    expect(await artifactsOf(s, chat.interviewId)).toMatchObject({ steps: 3, attempts: 2, experiments: 1 });

    s.clock.advance(14 * DAY_MS + MINUTE_MS);
    expect(await purgeDueTranscripts(s.ctx)).toBe(1);
    await purgeShortLivedRows(s.ctx);
    const after = await artifactsOf(s, chat.interviewId);
    expect(after).toMatchObject({ steps: 0, attempts: 0, experiments: 0 });
    expect(after.grades).toEqual([expect.objectContaining({ id: gradeId, verdict: "good", notesEnc: null })]);
    // The chat's own model calls (three turns and the extraction) are past their 14 real days too.
    expect(s.logger.entries).toContainEqual({
      level: "info",
      event: "test_artifacts_purged",
      fields: { steps: 3, attempts: 2, experiments: 1, grade_notes: 1, calls: 4 },
    });
  });

  it("goes the first tick after a minor's chat ends, its transcript deleted at once", async () => {
    const link = await makeChatLink(s);
    await startInterview(s.ctx, link.participants);
    s.llm.setHandler("interview_turn", () => interviewerReply({ message: "Thanks.", topic: 1, minor_flag: true }));
    expect((await submitAnswer(s.ctx, link.participants, "It was fine")).endKind).toBe("minor");
    const interview = await interviewOf(s, link.requestId);
    expect(interview.transcriptEnc).toBeNull();
    // The step was recorded the same way as on any chat, and goes on the next tick.
    expect((await artifactsOf(s, interview.id)).steps).toBe(1);
    await purgeShortLivedRows(s.ctx);
    expect((await artifactsOf(s, interview.id)).steps).toBe(0);
  });

  it("goes the first tick after a second device's chat ends, its transcript deleted with it", async () => {
    const link = await makeChatLink(s);
    const session = await makeResponderSession(s.ctx, link.requestId);
    const shadowId = randomUUID();
    await s.ctx.db.insert(responses).values({
      id: shadowId,
      requestId: link.requestId,
      userId: link.userId,
      isShadow: true,
      responderSessionId: session.id,
      createdAt: s.ctx.clock.now(),
    });
    const device = { ...link.participants, responseId: shadowId };
    await startInterview(s.ctx, device);
    s.llm.setHandler("interview_turn", scriptedInterviewer);
    await submitAnswer(s.ctx, device, "The walk by the river");
    await endInterview(s.ctx, device);
    const [interview] = await s.ctx.db.select().from(interviews).where(eq(interviews.responseId, shadowId));
    expect(interview!.transcriptEnc).toBeNull();
    expect((await artifactsOf(s, interview!.id)).steps).toBe(1);
    await purgeShortLivedRows(s.ctx);
    expect((await artifactsOf(s, interview!.id)).steps).toBe(0);
  });

  it("goes with the chat at once when the device's answers are deleted (This wasn't me) or the account is", async () => {
    const wrongPerson = await answerChat(s);
    const session = await makeResponderSession(s.ctx, wrongPerson.requestId);
    await s.ctx.db.update(responses).set({ responderSessionId: session.id }).where(eq(responses.id, wrongPerson.responseId));
    await addExperimentAndGrade(s, wrongPerson.interviewId);
    await s.ctx.db.transaction((tx) => deleteDeviceData({ db: tx }, session.id));
    expect(await artifactsOf(s, wrongPerson.interviewId)).toEqual({ steps: 0, attempts: 0, experiments: 0, grades: [] });

    const deleted = await answerChat(s);
    await addExperimentAndGrade(s, deleted.interviewId);
    expect(await deleteAccount(s.ctx, deleted.userId)).toEqual({ deleted: true });
    expect(await artifactsOf(s, deleted.interviewId)).toEqual({ steps: 0, attempts: 0, experiments: 0, grades: [] });
  });

  it("survives every jump of the test clock, which keeps transcripts on real time", async () => {
    const chat = await answerChat(s);
    await addExperimentAndGrade(s, chat.interviewId);
    await jumpTestClock(s.ctx, { jump: "seven_days" });
    await jumpTestClock(s.ctx, { jump: "to", at: new Date(s.ctx.clock.now().getTime() + 60 * DAY_MS).toISOString() });
    // The jumps ran due work, the tick's purge included.
    expect((await interviewOf(s, chat.requestId)).transcriptEnc).not.toBeNull();
    const kept = await artifactsOf(s, chat.interviewId);
    expect(kept).toMatchObject({ steps: 3, attempts: 2, experiments: 1 });
    expect(openGradeNotes(s.ctx.crypto, kept.grades[0]!.id, kept.grades[0]!.notesEnc)).toBe("The AI missed the lateness.");
  });
});

describe("the model-call log's 14 days", () => {
  let s: StagingTestContext;
  beforeAll(async () => {
    s = await createStagingTestContext();
  });
  beforeEach(async () => {
    await s.reset();
    s.llm.setHandler("model_check", () => '{"ok":true}');
  });
  afterAll(async () => {
    await s.close();
  });

  const request = { purpose: "model_check" as const, model: "m", system: "s", messages: [{ role: "user" as const, content: "u" }], jsonSchema: {}, maxTokens: 10, effort: "low" as const, timeoutMs: 1000 };

  it("are real days: a jump never takes a call, and the first tick past 14 days does", async () => {
    await s.ctx.llm.completeJson(request);
    await jumpTestClock(s.ctx, { jump: "to", at: new Date(s.ctx.clock.now().getTime() + 30 * DAY_MS).toISOString() });
    await purgeShortLivedRows(s.ctx);
    expect(await s.ctx.db.select().from(testLlmCalls)).toHaveLength(1);

    s.clock.advance(14 * DAY_MS - MINUTE_MS);
    await purgeShortLivedRows(s.ctx);
    expect(await s.ctx.db.select().from(testLlmCalls)).toHaveLength(1);
    s.clock.advance(MINUTE_MS);
    await purgeShortLivedRows(s.ctx);
    expect(await s.ctx.db.select().from(testLlmCalls)).toEqual([]);
  });
});

describe("the test tables everywhere but the test environment", () => {
  let t: TestContext;
  let s: StagingTestContext;
  beforeAll(async () => {
    t = await createTestContext();
    s = await createStagingTestContext();
  });
  beforeEach(async () => {
    await t.reset();
    await s.reset();
  });
  afterAll(async () => {
    await t.close();
    await s.close();
  });

  /** One row in each of the ten tables, as a test environment's database handed to production would have. */
  async function fillEveryTestTable(ctx: AiTestContext["ctx"], interviewId: string) {
    const gradeId = await addExperimentAndGrade({ ctx } as AiTestContext, interviewId);
    const { caseId } = await seedTestCase({ ctx });
    const runId = randomUUID();
    const now = ctx.clock.now();
    await ctx.db.insert(testCaseRuns).values({
      id: runId,
      model: "m",
      effort: "low",
      extractionVersion: "extraction-v1",
      promptFingerprint: "abc",
      scope: "all",
      caseCount: 1,
      batchCount: 1,
      estimate: { aboutUsd: null, atMostUsd: null, basis: "typical" },
      createdAt: now,
    });
    await ctx.db.insert(testCaseResults).values({ id: randomUUID(), runId, caseId, batch: 0, position: 0 });
    await ctx.db.update(testGrades).set({ savedTestCaseId: caseId }).where(eq(testGrades.id, gradeId));
    await ctx.db.insert(testInterviewSteps).values({ id: randomUUID(), interviewId, entryIndex: 1, decision: "ai_question", attempts: [], createdAt: now });
    await ctx.db.insert(testLlmCalls).values({ id: randomUUID(), calledAt: now, purpose: "extraction", model: "m", effort: "low", outcome: "ok", latencyMs: 1 });
    await ctx.db.insert(testOutbox).values({ id: randomUUID(), toAddress: "someone@example.com", subject: "s", text: "t", createdAt: now });
    await ctx.db.insert(testSettings).values({ key: "something", value: { v: 1 } }).onConflictDoNothing();
  }

  it("are emptied by the daily run's last step, every one of them, with a count in the log", async () => {
    const fx = await makeEndedInterview(t);
    await fillEveryTestTable(t.ctx, fx.interviewId);
    const filled = await testTableCounts(t.ctx);
    expect(Object.values(filled).every((n) => n >= 1)).toBe(true);
    const rows = Object.values(filled).reduce((sum, n) => sum + n, 0);

    const counts = await runDailyMaintenance(t.ctx, "2026-11-02");
    expect(await testTableCounts(t.ctx)).toEqual(emptyCounts());
    // The daily run's own counts and log are as they were: the step adds none.
    expect(Object.keys(counts)).not.toContain("testTables");
    expect(t.logger.entries).toContainEqual({ level: "info", event: "test_tables_emptied", fields: { rows } });
    expect(t.logger.entries.find((entry) => entry.event === "daily_maintenance_done")?.fields).not.toHaveProperty("test_tables");
    // The interview itself and everything else stay.
    expect(await t.ctx.db.select().from(interviews).where(eq(interviews.id, fx.interviewId))).toHaveLength(1);
  });

  it("logs nothing on a normal day, when they are empty", async () => {
    expect(await emptyTestTablesOutsideTestEnvironment(t.ctx)).toBe(0);
    expect(t.logger.entries).toEqual([]);
  });

  it("are left alone in the test environment, whose tables they are", async () => {
    const chat = await answerChat(s);
    await fillEveryTestTable(s.ctx, chat.interviewId);
    const filled = await testTableCounts(s.ctx);
    expect(await emptyTestTablesOutsideTestEnvironment(s.ctx)).toBe(0);
    await runDailyMaintenance(s.ctx, "2026-11-02");
    expect(await testTableCounts(s.ctx)).toEqual(filled);
  });
});
