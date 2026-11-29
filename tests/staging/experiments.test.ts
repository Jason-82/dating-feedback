import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { TestExperimentsBody } from "@/lib/contracts";
import { TEST_TOOLS, type LlmEffort } from "@/lib/domain";
import { TEST_MODEL_CATALOG } from "@/server/config";
import { interviews, jobs, responses, staffAccessLog, staffUsers, testExperiments, themeItems } from "@/server/db/schema";
import { startInterview, submitAnswer } from "@/server/interview/service";
import { runDueJobs } from "@/server/jobs/runner";
import { experimentStatuses, startExperiments } from "@/server/staging/ai/experiments";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { makeStaff } from "../helpers/fixtures";
import { answerChat, answerQuickOnly, extractionReply, makeChatLink, scriptedInterviewer } from "./ai-support";

/**
 * Re-runs of one chat (src/server/staging/ai/experiments.ts, final design 5.5): catalog models and
 * efforts only, deduped and capped, on an ended chat whose transcript still exists, one batch and one
 * background job per request, created together. Their statuses are content-free. Test environment only.
 */

const [FIRST, SECOND] = TEST_MODEL_CATALOG;
const STATUS_KEYS = ["batchId", "configProblem", "createdAt", "effort", "failure", "finishedAt", "id", "model", "modelLabel", "status", "waiting"];

describe("re-running a chat", () => {
  let s: StagingTestContext;
  let staff: Awaited<ReturnType<typeof makeStaff>>;
  beforeAll(async () => {
    s = await createStagingTestContext();
  });
  beforeEach(async () => {
    await s.reset();
    staff = await makeStaff(s.ctx);
    s.llm.setHandler("extraction_experiment", () => extractionReply());
  });
  afterAll(async () => {
    await s.close();
  });

  async function toolJobs() {
    return s.ctx.db.select().from(jobs).where(eq(jobs.kind, "run_test_extraction"));
  }

  it("queues one batch and one background job per request, with each catalog model and effort once", async () => {
    const chat = await answerChat(s);
    const storedBefore = await s.ctx.db.select().from(themeItems);
    const responsesBefore = await s.ctx.db.select().from(responses);
    const interviewsBefore = await s.ctx.db.select().from(interviews);
    const body: TestExperimentsBody = {
      runs: [
        { model: FIRST!.id, effort: "low" },
        { model: SECOND!.id, effort: "high" },
        { model: FIRST!.id, effort: "low" },
      ],
    };
    const { experiments } = await startExperiments(s.ctx, staff, chat.responseId, body);
    expect(experiments).toHaveLength(2);
    expect(new Set(experiments.map((experiment) => experiment.batchId)).size).toBe(1);
    expect(experiments.map((experiment) => [experiment.model, experiment.effort, experiment.status]).sort()).toEqual(
      [
        [FIRST!.id, "low", "queued"],
        [SECOND!.id, "high", "queued"],
      ].sort(),
    );
    const rows = await s.ctx.db.select().from(testExperiments);
    expect(rows.every((row) => row.interviewId === chat.interviewId && row.requestedByStaffId === staff.id)).toBe(true);
    const queued = await toolJobs();
    expect(queued).toEqual([
      expect.objectContaining({
        status: "queued",
        payload: { target: "experiments", id: experiments[0]!.batchId },
        dedupeKey: `test-extraction:experiments:${experiments[0]!.batchId}:0`,
        maxAttempts: TEST_TOOLS.jobMaxAttempts,
      }),
    ]);

    // A second request is a batch and a job of its own.
    await startExperiments(s.ctx, staff, chat.responseId, { runs: [{ model: SECOND!.id, effort: "low" }] });
    expect(await toolJobs()).toHaveLength(2);
    expect(new Set((await s.ctx.db.select().from(testExperiments)).map((row) => row.batchId)).size).toBe(2);

    // The job runs them; nothing the chat stored changes.
    await runDueJobs(s.ctx);
    const after = await experimentStatuses(s.ctx, staff, chat.responseId);
    expect(after.experiments.map((experiment) => experiment.status)).toEqual(["done", "done", "done"]);
    expect(await s.ctx.db.select().from(themeItems)).toEqual(storedBefore);
    expect(await s.ctx.db.select().from(responses)).toEqual(responsesBefore);
    expect(await s.ctx.db.select().from(interviews)).toEqual(interviewsBefore);
    expect(s.logger.entries.filter((entry) => entry.event === "test_experiments_queued").map((entry) => entry.fields)).toEqual([
      { interview_id: chat.interviewId, batch_id: experiments[0]!.batchId, runs: 2 },
      expect.objectContaining({ interview_id: chat.interviewId, runs: 1 }),
    ]);
  });

  it("takes catalog models and efforts only", async () => {
    const chat = await answerChat(s);
    for (const runs of [[{ model: "some-other-model", effort: "low" }], [{ model: FIRST!.id, effort: "max" }]]) {
      await expect(startExperiments(s.ctx, staff, chat.responseId, { runs } as TestExperimentsBody)).rejects.toMatchObject({ code: "bad_request" });
    }
    await expect(startExperiments(s.ctx, staff, chat.responseId, { runs: [{ model: "some-other-model", effort: "low" }] })).rejects.toMatchObject({
      message: "Pick one of the listed models.",
    });
    const tooMany = Array.from({ length: TEST_TOOLS.experimentsPerRequest + 1 }, () => ({ model: FIRST!.id, effort: "low" as LlmEffort }));
    await expect(startExperiments(s.ctx, staff, chat.responseId, { runs: tooMany })).rejects.toMatchObject({ code: "bad_request" });
    await expect(startExperiments(s.ctx, staff, chat.responseId, { runs: [] })).rejects.toMatchObject({ code: "bad_request" });
    expect(await s.ctx.db.select().from(testExperiments)).toEqual([]);
    expect(await toolJobs()).toEqual([]);
  });

  it("lets at most a set number of a chat's re-runs wait at once", async () => {
    const chat = await answerChat(s);
    const runs = TEST_MODEL_CATALOG.flatMap((spec) => (["low", "medium", "high"] as const).map((effort) => ({ model: spec.id, effort })));
    const room = TEST_TOOLS.experimentsQueuedPerAnswer;
    await startExperiments(s.ctx, staff, chat.responseId, { runs: runs.slice(0, room) });
    await expect(startExperiments(s.ctx, staff, chat.responseId, { runs: runs.slice(0, 1) })).rejects.toMatchObject({
      code: "conflict",
      message: `At most ${room} re-runs of a chat can wait at once. Let these finish first.`,
    });
    expect(await s.ctx.db.select().from(testExperiments)).toHaveLength(room);
    expect(await toolJobs()).toHaveLength(1);
    // Once they have run, there is room again.
    await runDueJobs(s.ctx);
    await startExperiments(s.ctx, staff, chat.responseId, { runs: runs.slice(0, 1) });
    expect(await s.ctx.db.select().from(testExperiments)).toHaveLength(room + 1);
  });

  it("needs an ended chat whose transcript still exists", async () => {
    const quick = await answerQuickOnly(s);
    const body: TestExperimentsBody = { runs: [{ model: FIRST!.id, effort: "low" }] };
    await expect(startExperiments(s.ctx, staff, quick.responseId, body)).rejects.toMatchObject({ code: "conflict", message: "This answer has no chat to re-run." });

    const link = await makeChatLink(s);
    s.llm.setHandler("interview_turn", scriptedInterviewer);
    await startInterview(s.ctx, link.participants);
    await submitAnswer(s.ctx, link.participants, "Still going.");
    const [open] = await s.ctx.db.select().from(interviews).where(eq(interviews.requestId, link.requestId));
    await expect(startExperiments(s.ctx, staff, open!.responseId, body)).rejects.toMatchObject({ code: "conflict", message: "Re-run a chat once it has ended." });

    const chat = await answerChat(s);
    await s.ctx.db.update(interviews).set({ transcriptEnc: null, transcriptDeletedAt: s.ctx.clock.now() }).where(eq(interviews.id, chat.interviewId));
    await expect(startExperiments(s.ctx, staff, chat.responseId, body)).rejects.toMatchObject({
      code: "conflict",
      message: "This chat's transcript is gone, so it can't be re-run. Save chats you want to keep as test cases.",
    });
    await expect(startExperiments(s.ctx, staff, randomUUID(), body)).rejects.toMatchObject({ code: "not_found" });
    expect(await s.ctx.db.select().from(testExperiments)).toEqual([]);
    expect(await toolJobs()).toEqual([]);
  });

  it("reports where re-runs stand with codes and times only, writing no access-log row, and nothing once the transcript is gone", async () => {
    const chat = await answerChat(s);
    await startExperiments(s.ctx, staff, chat.responseId, { runs: [{ model: FIRST!.id, effort: "medium" }] });
    const { experiments } = await experimentStatuses(s.ctx, staff, chat.responseId);
    expect(experiments).toHaveLength(1);
    expect(Object.keys(experiments[0]!).sort()).toEqual(STATUS_KEYS);
    expect(experiments[0]).toMatchObject({ model: FIRST!.id, modelLabel: FIRST!.label, effort: "medium", status: "queued", waiting: null, failure: null, finishedAt: null });
    expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([]);

    expect(await experimentStatuses(s.ctx, staff, (await answerQuickOnly(s)).responseId)).toEqual({ experiments: [] });
    await s.ctx.db.update(interviews).set({ transcriptEnc: null }).where(eq(interviews.id, chat.interviewId));
    expect(await experimentStatuses(s.ctx, staff, chat.responseId)).toEqual({ experiments: [] });
    await expect(experimentStatuses(s.ctx, staff, randomUUID())).rejects.toMatchObject({ code: "not_found" });
  });

  it("is refused for a disabled staff account", async () => {
    const chat = await answerChat(s);
    await s.ctx.db.update(staffUsers).set({ disabledAt: s.ctx.clock.now() }).where(eq(staffUsers.id, staff.id));
    const disabled = { id: staff.id, disabledAt: s.ctx.clock.now() };
    await expect(startExperiments(s.ctx, disabled, chat.responseId, { runs: [{ model: FIRST!.id, effort: "low" }] })).rejects.toMatchObject({ code: "forbidden" });
    await expect(experimentStatuses(s.ctx, disabled, chat.responseId)).rejects.toMatchObject({ code: "forbidden" });
    expect(await s.ctx.db.select().from(testExperiments)).toEqual([]);
  });
});

describe("re-runs outside the test environment", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  afterAll(async () => {
    await t.close();
  });

  it("are not found, and nothing is queued", async () => {
    const staff = await makeStaff(t.ctx);
    const chat = await answerChat(t);
    await expect(startExperiments(t.ctx, staff, chat.responseId, { runs: [{ model: FIRST!.id, effort: "low" }] })).rejects.toMatchObject({ code: "not_found" });
    await expect(experimentStatuses(t.ctx, staff, chat.responseId)).rejects.toMatchObject({ code: "not_found" });
    expect(await t.ctx.db.select().from(testExperiments)).toEqual([]);
    expect((await t.ctx.db.select().from(jobs)).filter((job) => job.kind === "run_test_extraction")).toEqual([]);
  });
});
