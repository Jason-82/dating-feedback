import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { users } from "@/server/db/schema";
import { moderationNoticeEmail } from "@/server/email/templates";
import { sendStaffSignInLink } from "@/server/auth/magic-link";
import { DeferJobError, InvalidJobPayloadError, jobHandlers, PermanentJobError } from "@/server/jobs/handlers";
import type { JobKind, JobPayload, JobRecord } from "@/server/jobs/queue";
import { sendNoReplyReminder } from "@/server/dates/reminders";
import { ExtractionDeferredError, markExtractionFailed, runExtraction } from "@/server/extraction/extract";
import { sweepStaleInterviews } from "@/server/interview/service";
import { releaseMonthlyReports, sendReportReadyEmail } from "@/server/reports/release";
import { purgeDueTranscripts, runDailyMaintenance } from "@/server/retention/maintenance";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { makeDate, makeUser } from "../helpers/fixtures";

// Each entry point is stubbed: these tests check what the registry dispatches, not what the
// modules behind it do (they have their own tests). The moderation notice runs for real, so the
// mapping of its payload errors and its account checks are covered here too. Extraction keeps its
// real deferral class, which the handler maps to a job deferral.
vi.mock("@/server/extraction/extract", async (importOriginal) => ({
  ExtractionDeferredError: (await importOriginal<typeof import("@/server/extraction/extract")>()).ExtractionDeferredError,
  runExtraction: vi.fn(),
  markExtractionFailed: vi.fn(),
}));
vi.mock("@/server/dates/reminders", () => ({ queueNoReplyReminders: vi.fn(), sendNoReplyReminder: vi.fn() }));
vi.mock("@/server/reports/release", () => ({ releaseMonthlyReports: vi.fn(), sendReportReadyEmail: vi.fn() }));
vi.mock("@/server/interview/service", () => ({ sweepStaleInterviews: vi.fn() }));
vi.mock("@/server/retention/maintenance", () => ({ runDailyMaintenance: vi.fn(), purgeDueTranscripts: vi.fn() }));
vi.mock("@/server/auth/magic-link", () => ({ sendStaffSignInLink: vi.fn() }));
// The test environment's run engine, which the handler loads only there, by dynamic import. Nothing
// here imports it, so `loaded` says whether the handler did.
const runEngine = vi.hoisted(() => ({ loaded: false, runTestExtractionJob: vi.fn(), failTestExtractionJob: vi.fn() }));
vi.mock("@/server/staging/ai/runs", () => {
  runEngine.loaded = true;
  return { runTestExtractionJob: runEngine.runTestExtractionJob, failTestExtractionJob: runEngine.failTestExtractionJob };
});

function jobOf(kind: JobKind, payload: JobPayload): JobRecord {
  return { id: randomUUID(), kind, payload, runAt: new Date(), attempts: 1, maxAttempts: 5, dedupeKey: null };
}

describe("job handlers", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset();
    vi.clearAllMocks();
  });
  afterAll(async () => {
    await t.close();
  });

  it("has a handler for every job kind", async () => {
    const { JOB_KINDS } = await import("@/server/jobs/queue");
    expect(Object.keys(jobHandlers).sort()).toEqual([...JOB_KINDS].sort());
  });

  it("extract_interview runs extraction, and after the last attempt marks it failed", async () => {
    const interviewId = randomUUID();
    const job = jobOf("extract_interview", { interviewId });
    await jobHandlers.extract_interview.run(t.ctx, job);
    expect(runExtraction).toHaveBeenCalledWith(t.ctx, interviewId);
    await jobHandlers.extract_interview.onFinalFailure!(t.ctx, job);
    expect(markExtractionFailed).toHaveBeenCalledWith(t.ctx, interviewId);
  });

  it("extract_interview defers its job to the hour extraction names when the model-call ceiling is reached", async () => {
    const retryAt = new Date("2026-11-02T16:00:00.000Z");
    vi.mocked(runExtraction).mockRejectedValueOnce(new ExtractionDeferredError(retryAt));
    const error = await jobHandlers.extract_interview.run(t.ctx, jobOf("extract_interview", { interviewId: randomUUID() })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeferJobError);
    expect(error).toMatchObject({ runAt: retryAt });
  });

  it("extract_interview passes any other extraction error on as it is, for the runner to retry", async () => {
    const failure = new RangeError("unusable reply");
    vi.mocked(runExtraction).mockRejectedValueOnce(failure);
    expect(await jobHandlers.extract_interview.run(t.ctx, jobOf("extract_interview", { interviewId: randomUUID() })).catch((e: unknown) => e)).toBe(
      failure,
    );
  });

  it("send_no_reply_reminder, send_report_ready and send_staff_sign_in_link pass their row's id on", async () => {
    const dateId = randomUUID();
    const reportId = randomUUID();
    const staffUserId = randomUUID();
    await jobHandlers.send_no_reply_reminder.run(t.ctx, jobOf("send_no_reply_reminder", { dateId }));
    await jobHandlers.send_report_ready.run(t.ctx, jobOf("send_report_ready", { reportId }));
    await jobHandlers.send_staff_sign_in_link.run(t.ctx, jobOf("send_staff_sign_in_link", { staffUserId }));
    expect(sendNoReplyReminder).toHaveBeenCalledWith(t.ctx, dateId);
    expect(sendReportReadyEmail).toHaveBeenCalledWith(t.ctx, reportId);
    expect(sendStaffSignInLink).toHaveBeenCalledWith(t.ctx, staffUserId);
  });

  it("sweep_stale_interviews deletes due transcripts and ends abandoned interviews", async () => {
    await jobHandlers.sweep_stale_interviews.run(t.ctx, jobOf("sweep_stale_interviews", {}));
    expect(purgeDueTranscripts).toHaveBeenCalledWith(t.ctx);
    expect(sweepStaleInterviews).toHaveBeenCalledWith(t.ctx);
  });

  it("daily_maintenance and monthly_reports pass the day and the period on", async () => {
    await jobHandlers.daily_maintenance.run(t.ctx, jobOf("daily_maintenance", { day: "2026-11-27" }));
    await jobHandlers.monthly_reports.run(t.ctx, jobOf("monthly_reports", { period: "2026-12" }));
    expect(runDailyMaintenance).toHaveBeenCalledWith(t.ctx, "2026-11-27");
    expect(releaseMonthlyReports).toHaveBeenCalledWith(t.ctx, "2026-12");
  });

  const malformed: [JobKind, JobPayload, string][] = [
    ["extract_interview", {}, "interviewId"],
    ["extract_interview", { interviewId: "1; drop table jobs" }, "interviewId"],
    ["send_no_reply_reminder", { dateId: 42 }, "dateId"],
    ["send_report_ready", { reportId: null }, "reportId"],
    ["daily_maintenance", { day: "2026-02-30" }, "day"],
    ["monthly_reports", { period: "2026-13" }, "period"],
    ["send_moderation_notice", { userId: "nope", action: "warn" }, "userId"],
    ["send_moderation_notice", { userId: randomUUID(), action: "delete_everything" }, "action"],
    ["send_moderation_notice", {}, "userId"],
    ["send_staff_sign_in_link", { staffUserId: "mod@example.com" }, "staffUserId"],
  ];

  it.each(malformed)("rejects a malformed %s payload %j before anything runs", async (kind, payload, field) => {
    const error = await jobHandlers[kind].run(t.ctx, jobOf(kind, payload)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidJobPayloadError);
    expect(error).toMatchObject({ field });
    const entries = [runExtraction, sendNoReplyReminder, sendReportReadyEmail, runDailyMaintenance, releaseMonthlyReports, sendStaffSignInLink];
    for (const entry of entries) expect(entry).not.toHaveBeenCalled();
    expect(t.email.sent).toEqual([]);
  });

  it("never puts a payload value in the error", async () => {
    const error = await jobHandlers.send_report_ready.run(t.ctx, jobOf("send_report_ready", { reportId: "alex@example.com" })).catch((e: unknown) => e);
    expect(String((error as Error).message)).not.toContain("alex@example.com");
  });

  describe("send_moderation_notice", () => {
    it("emails the account's address the fixed notice, which names no date or link", async () => {
      const user = await makeUser(t.ctx);
      const date = await makeDate(t.ctx, user.id, { label: "Jordan from climbing", dateOfDate: "2026-10-31" });

      await jobHandlers.send_moderation_notice.run(t.ctx, jobOf("send_moderation_notice", { userId: user.id, action: "warn" }));

      expect(t.email.sent).toHaveLength(1);
      const [sent] = t.email.sent;
      const expected = moderationNoticeEmail({ to: user.email, action: "warn", appName: t.ctx.config.appName });
      expect(sent).toMatchObject({ to: user.email, subject: expected.subject, text: expected.text, tag: "moderation" });
      for (const detail of [date.label, "Jordan", date.dateOfDate, "Oct 31", "/r/", t.ctx.config.appUrl]) {
        expect(`${sent!.subject}\n${sent!.text}`).not.toContain(detail);
      }
    });

    it("sends nothing to an account deleted since, and counts as done", async () => {
      const user = await makeUser(t.ctx);
      await t.ctx.db.delete(users).where(eq(users.id, user.id));

      await expect(
        jobHandlers.send_moderation_notice.run(t.ctx, jobOf("send_moderation_notice", { userId: user.id, action: "suspend" })),
      ).resolves.toBeUndefined();
      expect(t.email.sent).toEqual([]);
    });

    it("skips a warning to an account banned since, and counts as done", async () => {
      const user = await makeUser(t.ctx, { status: "banned" });

      await expect(
        jobHandlers.send_moderation_notice.run(t.ctx, jobOf("send_moderation_notice", { userId: user.id, action: "warn" })),
      ).resolves.toBeUndefined();
      expect(t.email.sent).toEqual([]);
    });

    it("lets a failed send throw as an ordinary error, so the job retries", async () => {
      const user = await makeUser(t.ctx);
      const failing = { ...t.ctx, email: { send: async () => Promise.reject(new Error("timeout")) } };

      const error = await jobHandlers.send_moderation_notice
        .run(failing, jobOf("send_moderation_notice", { userId: user.id, action: "warn" }))
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(InvalidJobPayloadError);
    });
  });

  describe("run_test_extraction (the test environment's re-runs and test-case runs)", () => {
    const target = () => ({ target: "case_batch", id: randomUUID(), batch: 2 });

    it("refuses outside the test environment, before reading the payload or loading anything", async () => {
      const payloads: JobPayload[] = [target(), { target: "nonsense" }, {}];
      for (const payload of payloads) {
        const error = await jobHandlers.run_test_extraction.run(t.ctx, jobOf("run_test_extraction", payload)).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(PermanentJobError);
        expect(error).not.toBeInstanceOf(InvalidJobPayloadError);
        expect((error as Error).message).toBe("Test environment only.");
      }
      await expect(jobHandlers.run_test_extraction.onFinalFailure!(t.ctx, jobOf("run_test_extraction", target()))).resolves.toBeUndefined();
      expect(runEngine.loaded).toBe(false);
      expect(runEngine.runTestExtractionJob).not.toHaveBeenCalled();
      expect(runEngine.failTestExtractionJob).not.toHaveBeenCalled();
    });

    describe("in the test environment", () => {
      let s: StagingTestContext;
      beforeAll(async () => {
        s = await createStagingTestContext();
      });
      afterAll(async () => {
        await s.close();
      });

      it("hands the run engine its target, and defers the job to the hour the engine names", async () => {
        const payload = target();
        runEngine.runTestExtractionJob.mockResolvedValueOnce({ kind: "done" });
        await jobHandlers.run_test_extraction.run(s.ctx, jobOf("run_test_extraction", payload));
        expect(runEngine.runTestExtractionJob).toHaveBeenCalledWith(s.ctx, payload);

        const retryAt = new Date("2026-11-02T16:00:00.000Z");
        runEngine.runTestExtractionJob.mockResolvedValueOnce({ kind: "deferred", retryAt });
        const error = await jobHandlers.run_test_extraction
          .run(s.ctx, jobOf("run_test_extraction", { target: "experiments", id: payload.id }))
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(DeferJobError);
        expect(error).toMatchObject({ runAt: retryAt });
        expect(runEngine.runTestExtractionJob).toHaveBeenLastCalledWith(s.ctx, { target: "experiments", id: payload.id });

        await jobHandlers.run_test_extraction.onFinalFailure!(s.ctx, jobOf("run_test_extraction", payload));
        expect(runEngine.failTestExtractionJob).toHaveBeenCalledWith(s.ctx, payload);
      });

      it.each([
        [{ target: "experiments" }, "id"],
        [{ target: "experiments", id: "not-a-uuid" }, "id"],
        [{ target: "everything", id: randomUUID() }, "target"],
        [{ id: randomUUID() }, "target"],
        [{ target: "case_batch", id: randomUUID() }, "batch"],
        [{ target: "case_batch", id: randomUUID(), batch: -1 }, "batch"],
        [{ target: "case_batch", id: randomUUID(), batch: 1.5 }, "batch"],
        [{ target: "case_batch", id: randomUUID(), batch: "1" }, "batch"],
      ] as [JobPayload, string][])("rejects the malformed payload %j, naming %s, before running anything", async (payload, field) => {
        const error = await jobHandlers.run_test_extraction.run(s.ctx, jobOf("run_test_extraction", payload)).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(InvalidJobPayloadError);
        expect(error).toMatchObject({ field });
        expect(runEngine.runTestExtractionJob).not.toHaveBeenCalled();
      });
    });
  });
});
