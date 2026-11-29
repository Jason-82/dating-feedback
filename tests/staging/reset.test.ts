import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asc, is, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { createSession, getStaffForSession } from "@/server/auth";
import { addDays, realNow } from "@/server/clock";
import { DEFAULT_MODEL } from "@/server/config";
import type { AppContext } from "@/server/context";
import { rowsOf } from "@/server/db/client";
import { claimDatabaseEnvironment, DatabaseEnvironmentMismatch, readDatabaseOwner } from "@/server/db/environment-marker";
import * as schema from "@/server/db/schema";
import { enqueueJob } from "@/server/jobs/queue";
import { createSafetyReport } from "@/server/moderation";
import { jumpTestClock, readClockOffset, RESET_TABLES, resetTestEnvironment, WRONG_PASSCODE_MESSAGE } from "@/server/staging";
import {
  attemptRowFromEvent,
  callLogRow,
  caseTranscriptOf,
  openCaseTitle,
  sealCaseResponder,
  sealCaseTitle,
  sealCaseTranscript,
  sealGradeNotes,
  sealStepReplies,
} from "@/server/staging/ai/codecs";
import { createStagingTestContext, createTestContext, STAGING_PASSCODE, type StagingTestContext, type TestContext } from "../helpers/context";
import { makeDate, makeRequest, makeResponderSession, makeResponse, makeStaff, makeUser } from "../helpers/fixtures";
import { makeInterview } from "../retention/support";

/**
 * The test panel's reset: all app data goes but the staff accounts, the taxonomy, the mark saying the
 * database is the test environment's, the AI testing tools' test cases (with their runs and results)
 * and the migration history, and the clock goes back on real time. It asks for the passcode again,
 * and checks the database is still the test environment's.
 */

/** What a reset keeps: the three app tables, and the test cases with their runs and results. */
const KEPT = ["database_environment", "staff_users", "taxonomy", "test_case_results", "test_case_runs", "test_cases"];

const REAL_NOW = "2026-11-20T10:00:00.000Z";
const SCHEMA_TABLES = Object.values(schema as Record<string, unknown>)
  .filter((value): value is PgTable => is(value, PgTable))
  .map((table) => getTableConfig(table).name)
  .sort();

let t: StagingTestContext;
beforeAll(async () => {
  t = await createStagingTestContext({ now: REAL_NOW });
});
beforeEach(async () => {
  await t.reset(REAL_NOW);
});
afterAll(async () => {
  await t.close();
});

async function rowCounts(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of SCHEMA_TABLES) {
    const [row] = rowsOf<{ n: number }>(await t.ctx.db.execute(sql.raw(`select count(*)::int as n from "${table}"`)));
    counts[table] = row?.n ?? 0;
  }
  return counts;
}

async function migrationsApplied(): Promise<number> {
  const [row] = rowsOf<{ n: number }>(await t.ctx.db.execute(sql`select count(*)::int as n from drizzle.__drizzle_migrations`));
  return row?.n ?? 0;
}

/** One row (at least) in every table, written the way the app writes them where that's simple. */
async function fillEveryTable() {
  const { ctx } = t;
  const now = ctx.clock.now();
  await claimDatabaseEnvironment(ctx, "staging");
  const staff = await makeStaff(ctx, { email: "founder@example.com", role: "admin" });
  const user = await makeUser(ctx);
  await ctx.db.insert(schema.userIdentities).values({ id: randomUUID(), userId: user.id, provider: "google", subject: "pretend-subject", createdAt: now });
  await ctx.db.insert(schema.authMagicLinks).values({ id: randomUUID(), tokenHash: "hash", email: user.email, purpose: "requester", expiresAt: addDays(now, 1), createdAt: now });
  await createSession(ctx, { userId: user.id });
  await createSession(ctx, { staffId: staff.id });
  const date = await makeDate(ctx, user.id);
  const request = await makeRequest(ctx, date);
  await ctx.db.insert(schema.requesterEvents).values({ id: randomUUID(), userId: user.id, kind: "link_created", createdAt: now });
  await makeResponderSession(ctx, request.id);
  const response = await makeResponse(ctx, request, { items: [{ code: "positive.fun", polarity: "positive", source: "interview" }] });
  const reportId = randomUUID();
  await ctx.db.insert(schema.reports).values({ id: reportId, userId: user.id, period: "2026-11", nResponses: 3, content: {}, releasedAt: now });
  await ctx.db.insert(schema.allTimeViews).values({ userId: user.id, nResponses: 3, content: {}, updatedAt: now });
  await createSafetyReport(ctx, { requestId: request.id, userId: user.id, source: "form", category: "other", details: "Pretend details", transcript: null });
  await ctx.db.insert(schema.moderationActions).values({ id: randomUUID(), userId: user.id, action: "warn", reason: "pretend", staffId: staff.id, createdAt: now });
  await ctx.db.insert(schema.staffAccessLog).values({ id: randomUUID(), staffId: staff.id, objectType: "user", objectId: user.id, reason: "pretend", createdAt: now });
  // A window longer than the jump below, which runs due work and so purges ended windows.
  await ctx.rateLimiter.hit("pretend:bucket", 5, 12 * 60 * 60_000);
  await ctx.db.insert(schema.groupingSignals).values({ id: randomUUID(), userId: user.id, responseId: response.id, key: "pretend", expiresAt: addDays(now, 1) });
  await ctx.db.insert(schema.llmCallCounters).values({ hour: now, calls: 1 });
  await ctx.email.send({ to: user.email, subject: "Pretend", text: "Pretend", tag: "account" });
  await enqueueJob(ctx, { kind: "send_report_ready", payload: { reportId }, runAt: addDays(now, 30) });
  const testCase = await fillAiTestingTables(ctx, { user, staffId: staff.id });
  await jumpTestClock(ctx, { jump: "to", at: "2026-11-20T11:00:00.000Z" });
  return { staffId: staff.id, testCase };
}

/**
 * A row in each of the AI testing tools' tables: what they recorded about a chat whose transcript is
 * still there (so no purge on the jump's run takes them first), a recent model-call log row (real
 * time), and a test case with a run still queued, a finished run and their results.
 */
async function fillAiTestingTables(ctx: AppContext, input: { user: { id: string }; staffId: string }) {
  const now = ctx.clock.now();
  const real = realNow(ctx.clock);
  const date = await makeDate(ctx, input.user.id);
  const request = await makeRequest(ctx, date);
  const response = await makeResponse(ctx, request);
  const interview = await makeInterview(ctx, { id: response.id, requestId: request.id }, { startedAt: now, endedAt: now });

  const stepId = randomUUID();
  await ctx.db.insert(schema.testInterviewSteps).values({
    id: stepId,
    interviewId: interview.id,
    entryIndex: 3,
    decision: "script_question",
    replaced: "follow_up_not_allowed",
    attempts: [{ outcome: "ok", problem: null, configProblem: null, latencyMs: 800, servedModel: DEFAULT_MODEL, usage: null }],
    repliesEnc: sealStepReplies(ctx.crypto, stepId, ["Pretend follow-up?"]),
    createdAt: now,
  });
  const experimentId = randomUUID();
  await ctx.db.insert(schema.testExperiments).values({
    id: experimentId,
    interviewId: interview.id,
    batchId: randomUUID(),
    model: DEFAULT_MODEL,
    effort: "high",
    status: "done",
    requestedByStaffId: input.staffId,
    createdAt: now,
  });
  await ctx.db.insert(schema.testExtractionAttempts).values(
    attemptRowFromEvent(
      ctx.crypto,
      {
        interviewId: interview.id,
        experimentId,
        runId: randomUUID(),
        attempt: 1,
        model: DEFAULT_MODEL,
        effort: "high",
        purpose: "extraction_experiment",
        extractionVersion: "extraction-test",
        promptFingerprint: "abc123",
        promptChars: 5000,
        call: { ok: true, failure: null, configProblem: null, httpStatus: null, errorClass: null, latencyMs: 900, servedModel: DEFAULT_MODEL, usage: null, fallbackUsed: false, text: "{}" },
        judgement: { kind: "usable", safetyFlag: false, turningPointStage: null, explained: { kept: [], dropped: [] } },
      },
      { id: randomUUID(), createdAt: now },
    ),
  );
  await ctx.db.insert(schema.testLlmCalls).values(
    callLogRow(
      { purpose: "interview_turn", model: DEFAULT_MODEL, effort: "low" },
      { ok: true, failure: null, configProblem: null, httpStatus: null, errorClass: null, latencyMs: 700, servedModel: DEFAULT_MODEL, usage: null, fallbackUsed: false, text: null },
      real,
    ),
  );

  const caseId = randomUUID();
  await ctx.db.insert(schema.testCases).values({
    id: caseId,
    titleEnc: sealCaseTitle(ctx.crypto, caseId, "Pretend saved chat"),
    context: "single_date",
    transcriptEnc: sealCaseTranscript(ctx.crypto, caseId, caseTranscriptOf([{ role: "responder", kind: "answer", text: "Pretend answer", at: now.toISOString() }])),
    responderEnc: sealCaseResponder(ctx.crypto, caseId, { requesterFirstName: "Alex", pronoun: "they", dateOfDate: "2026-11-01" }),
    userMessageChars: 400,
    expected: { safetyFlag: false, items: [{ code: "positive.fun", polarity: "positive", kind: null, stage: null }] },
    createdByStaffId: input.staffId,
    createdAt: real,
    updatedAt: real,
  });
  const gradeId = randomUUID();
  await ctx.db.insert(schema.testGrades).values({
    id: gradeId,
    interviewId: interview.id,
    verdict: "good",
    notesEnc: sealGradeNotes(ctx.crypto, gradeId, "Pretend notes"),
    savedTestCaseId: caseId,
    gradedByStaffId: input.staffId,
    createdAt: now,
    updatedAt: now,
  });
  const run = (status: "queued" | "done") => ({
    id: randomUUID(),
    model: DEFAULT_MODEL,
    effort: "medium" as const,
    extractionVersion: "extraction-test",
    promptFingerprint: "abc123",
    scope: "one" as const,
    status,
    waiting: status === "queued" ? ("over_budget" as const) : null,
    caseCount: 1,
    batchCount: 1,
    estimate: { aboutUsd: 0.01, atMostUsd: 0.05, basis: "typical" as const },
    createdByStaffId: input.staffId,
    createdAt: real,
    finishedAt: status === "done" ? real : null,
  });
  const [queued, done] = [run("queued"), run("done")];
  await ctx.db.insert(schema.testCaseRuns).values([queued, done]);
  const result = (runId: string, status: "queued" | "running" | "done") => ({
    id: randomUUID(),
    runId,
    caseId,
    batch: 0,
    position: 0,
    status,
    outcome: status === "done" ? ("pass" as const) : null,
    startedAt: status === "queued" ? null : real,
    finishedAt: status === "done" ? real : null,
  });
  await ctx.db.insert(schema.testCaseResults).values([result(queued.id, "queued"), result(done.id, "done")]);
  return { caseId, queuedRunId: queued.id, doneRunId: done.id, at: real };
}

describe("resetting the test environment", () => {
  it("empties every table but the staff accounts, the taxonomy and the database's mark, leaves the migrations, and puts the clock back", async () => {
    const { staffId } = await fillEveryTable();
    const before = await rowCounts();
    expect(Object.entries(before).filter(([, n]) => n === 0)).toEqual([]);
    const migrations = await migrationsApplied();
    expect(migrations).toBeGreaterThan(0);
    expect(t.ctx.clock.now().toISOString()).toBe("2026-11-20T11:00:00.000Z");

    const { session, clock } = await resetTestEnvironment(t.ctx, { passcode: STAGING_PASSCODE, staffId });

    const after = await rowCounts();
    expect(after).toEqual({
      ...Object.fromEntries(SCHEMA_TABLES.map((name) => [name, 0])),
      staff_users: before.staff_users,
      taxonomy: before.taxonomy,
      database_environment: 1,
      auth_sessions: 1,
      test_cases: before.test_cases,
      test_case_runs: before.test_case_runs,
      test_case_results: before.test_case_results,
    });
    expect(await readDatabaseOwner(t.ctx.db)).toBe("staging");
    expect(await migrationsApplied()).toBe(migrations);
    expect(clock).toMatchObject({ now: REAL_NOW, offsetMs: 0 });
    expect(await readClockOffset(t.ctx.db)).toBe(0);
    expect(t.ctx.clock.now().toISOString()).toBe(REAL_NOW);
    // The one session left is the fresh one for whoever reset, on the real-time clock.
    expect((await getStaffForSession(t.ctx, session.token))?.id).toBe(staffId);
    expect(session.expiresAt.toISOString()).toBe("2026-11-20T22:00:00.000Z");
  });

  it("covers every table the schema has but the six it keeps, so a new table is emptied too", () => {
    expect([...RESET_TABLES, ...KEPT].sort()).toEqual(SCHEMA_TABLES);
    expect(RESET_TABLES).toEqual(
      expect.arrayContaining([
        "test_outbox",
        "test_settings",
        "jobs",
        "users",
        "safety_reports",
        "test_llm_calls",
        "test_interview_steps",
        "test_experiments",
        "test_extraction_attempts",
        "test_grades",
      ]),
    );
  });

  it("keeps the test cases as they were, and cancels what was still to run of their runs, on real time", async () => {
    const { staffId, testCase } = await fillEveryTable();
    const runs = () => t.ctx.db.select().from(schema.testCaseRuns).orderBy(asc(schema.testCaseRuns.createdAt), asc(schema.testCaseRuns.status));
    const results = () => t.ctx.db.select().from(schema.testCaseResults);
    const [savedCase] = await t.ctx.db.select().from(schema.testCases);
    const finishedBefore = (await results()).find((result) => result.runId === testCase.doneRunId);

    await resetTestEnvironment(t.ctx, { passcode: STAGING_PASSCODE, staffId });

    const [keptCase] = await t.ctx.db.select().from(schema.testCases);
    expect(keptCase).toEqual(savedCase);
    expect(openCaseTitle(t.ctx.crypto, keptCase!.id, keptCase!.titleEnc)).toBe("Pretend saved chat");
    // The reset ran on real time (10:00), an hour behind where the test clock had been moved.
    const at = new Date(REAL_NOW);
    expect(Object.fromEntries((await runs()).map((run) => [run.id, [run.status, run.waiting, run.finishedAt?.toISOString()]]))).toEqual({
      [testCase.queuedRunId]: ["cancelled", null, at.toISOString()],
      [testCase.doneRunId]: ["done", null, testCase.at.toISOString()],
    });
    const after = await results();
    expect(after.find((result) => result.runId === testCase.queuedRunId)).toMatchObject({ status: "cancelled", finishedAt: at });
    expect(after.find((result) => result.runId === testCase.doneRunId)).toEqual(finishedBefore);
  });

  it("asks for the passcode again: a wrong one changes nothing", async () => {
    const { staffId } = await fillEveryTable();
    const before = await rowCounts();
    for (const passcode of ["", "not the passcode", `${STAGING_PASSCODE}!`]) {
      await expect(resetTestEnvironment(t.ctx, { passcode, staffId })).rejects.toMatchObject({ code: "forbidden", message: WRONG_PASSCODE_MESSAGE });
    }
    expect(await rowCounts()).toEqual(before);
    expect(t.ctx.clock.now().toISOString()).toBe("2026-11-20T11:00:00.000Z");
  });

  it("claims a database no environment has claimed, as the test environment's start does", async () => {
    const staff = await makeStaff(t.ctx, { email: "founder@example.com", role: "admin" });
    expect(await readDatabaseOwner(t.ctx.db)).toBeNull();
    await resetTestEnvironment(t.ctx, { passcode: STAGING_PASSCODE, staffId: staff.id });
    expect(await readDatabaseOwner(t.ctx.db)).toBe("staging");
  });

  it("refuses, right before emptying anything, a database production has claimed", async () => {
    const { staffId } = await fillEveryTable();
    await t.ctx.db.update(schema.databaseEnvironment).set({ env: "production" });
    const before = await rowCounts();
    await expect(resetTestEnvironment(t.ctx, { passcode: STAGING_PASSCODE, staffId })).rejects.toBeInstanceOf(DatabaseEnvironmentMismatch);
    expect(await rowCounts()).toEqual(before);
    expect(t.ctx.clock.now().toISOString()).toBe("2026-11-20T11:00:00.000Z");
    expect(t.logger.entries.filter((entry) => entry.event === "database_environment_mismatch")).toEqual([
      { level: "error", event: "database_environment_mismatch", fields: { app_env: "staging", database_env: "production" } },
    ]);
  });
});

describe("resetting anywhere else", () => {
  let other: TestContext;
  beforeAll(async () => {
    other = await createTestContext();
  });
  afterAll(async () => {
    await other.close();
  });

  it("is refused, even with the passcode, and deletes nothing", async () => {
    const user = await makeUser(other.ctx);
    const staff = await makeStaff(other.ctx);
    await expect(resetTestEnvironment(other.ctx, { passcode: STAGING_PASSCODE, staffId: staff.id })).rejects.toMatchObject({ code: "not_found" });
    expect((await other.ctx.db.select().from(schema.users)).map((row) => row.id)).toEqual([user.id]);
  });
});
