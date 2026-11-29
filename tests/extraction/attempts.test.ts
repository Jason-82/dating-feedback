import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { jobs } from "@/server/db/schema";
import {
  EXTRACTION_ATTEMPTS,
  ExtractionDeferredError,
  judgeExtractionResult,
  productionExtractionSettings,
  runExtraction,
  runExtractionAttempts,
  skipReasonFor,
  type ExtractionAttemptRecord,
  type SkipReason,
} from "@/server/extraction/extract";
import {
  buildExtractionRequest,
  buildExtractionUserMessage,
  EXTRACTION_MAX_TOKENS,
  EXTRACTION_SYSTEM_PROMPT,
  extractionPromptFingerprint,
} from "@/server/extraction/prompt";
import { EXTRACTION_JSON_SCHEMA } from "@/server/extraction/schema";
import { enqueueJob } from "@/server/jobs/queue";
import { runDueJobs } from "@/server/jobs/runner";
import type { LlmJsonResult } from "@/server/llm/types";
import { purgeDueTranscripts } from "@/server/retention/maintenance";
import type { TestSkipReason } from "@/lib/domain";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { REQUESTER_NAME, inTurn, interviewItems, interviewRow, item, loggedText, makeEndedInterview, reply, sampleEntries } from "./helpers";

/**
 * Production's extraction through the one attempt loop the AI testing tools share (final design 3.7
 * and 3.8): the same requests and stored themes as before, decision 5's config errors deferred
 * rather than retried, and the hooks the tools use, which production leaves empty.
 */

const CONFIG_ERROR: LlmJsonResult = {
  ok: false,
  reason: "config_error",
  configProblem: "authentication",
  httpStatus: 401,
  latencyMs: 12,
  detail: "AuthenticationError:401",
};

/** A sure type check: true only when the two unions have exactly the same members. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

describe("production extraction through the attempt loop", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset();
    t.llm.setHandler("extraction", undefined);
  });
  afterAll(async () => {
    await t.close();
  });

  it("sends exactly the requests it sent before, retry included, with no new key", async () => {
    const fx = await makeEndedInterview(t);
    t.llm.setHandler("extraction", inTurn("{ not json", reply()));
    expect(await runExtraction(t.ctx, fx.interviewId)).toBe("done");

    const context = "single_date" as const;
    const first = buildExtractionRequest(t.ctx.config, { context, entries: fx.entries, retryNote: null });
    const second = buildExtractionRequest(t.ctx.config, {
      context,
      entries: fx.entries,
      retryNote: "Your previous reply could not be used: it was not valid JSON. Reply again with only JSON that matches the schema.",
    });
    expect(t.llm.calls).toStrictEqual([first, second]);
    expect(Object.keys(first).sort()).toEqual(["effort", "jsonSchema", "maxTokens", "messages", "model", "purpose", "system", "timeoutMs"]);
    expect(first).toMatchObject({ purpose: "extraction", model: t.ctx.config.llm.extractionModel, effort: t.ctx.config.llm.extractionEffort });
  });

  it("has no recorder outside the test environment, so nothing is handed one", () => {
    expect(t.ctx.testRecorder).toBeUndefined();
    expect("testRecorder" in t.ctx).toBe(false);
    expect(productionExtractionSettings(t.ctx.config)).toStrictEqual({
      model: t.ctx.config.llm.extractionModel,
      effort: t.ctx.config.llm.extractionEffort,
      purpose: "extraction",
    });
  });

  it("defers a config error through the job, with its attempt given back, one call and an error-level log of ids and codes", async () => {
    const fx = await makeEndedInterview(t);
    t.llm.setHandler("extraction", () => CONFIG_ERROR);
    const { id } = await enqueueJob(t.ctx, { kind: "extract_interview", payload: { interviewId: fx.interviewId }, dedupeKey: `extract:${fx.interviewId}` });

    expect(await runDueJobs(t.ctx)).toEqual({ claimed: 1, done: 0, retried: 0, failed: 0, deferred: 1 });
    const [job] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, id));
    // The next hour, with the attempt given back.
    expect(job).toMatchObject({ status: "queued", attempts: 0, runAt: new Date("2026-11-02T16:00:00.000Z"), lastError: null });
    // No retry: the same request couldn't get past a refused setup, and would be one more counted call.
    expect(t.llm.calls).toHaveLength(1);
    expect((await interviewRow(t, fx.interviewId)).extractionStatus).toBe("queued");
    expect(await interviewItems(t, fx.interviewId)).toEqual([]);

    expect(t.logger.entries.filter((entry) => entry.event === "extraction_model_config_error")).toEqual([
      { level: "error", event: "extraction_model_config_error", fields: { interview_id: fx.interviewId, config_problem: "authentication", provider_status: 401 } },
    ]);
    expect(t.logger.entries.filter((entry) => entry.event === "extraction_reply_rejected")).toEqual([]);
    expect(loggedText(t)).not.toContain(REQUESTER_NAME);
  });

  it("throws the deferral with its reason when called directly", async () => {
    const fx = await makeEndedInterview(t);
    t.llm.setHandler("extraction", () => CONFIG_ERROR);
    const error = await runExtraction(t.ctx, fx.interviewId).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExtractionDeferredError);
    expect(error).toMatchObject({ reason: "config_error", retryAt: new Date("2026-11-02T16:00:00.000Z") });
    expect((error as Error).message).toBe("The model provider refused the app's setup.");
    expect(new ExtractionDeferredError(new Date()).reason).toBe("over_budget");
  });

  it("keeps deferring each hour while the setup is refused, then skips once the transcript is purged (the wait ends at 14 days)", async () => {
    const fx = await makeEndedInterview(t);
    t.llm.setHandler("extraction", () => CONFIG_ERROR);
    await enqueueJob(t.ctx, { kind: "extract_interview", payload: { interviewId: fx.interviewId }, dedupeKey: `extract:${fx.interviewId}` });
    expect((await runDueJobs(t.ctx)).deferred).toBe(1);
    t.clock.set("2026-11-02T16:00:00.000Z");
    expect((await runDueJobs(t.ctx)).deferred).toBe(1);

    // The 14 days are up: the transcript goes, and the next run skips the chat without a model call.
    t.clock.set(new Date(fx.endedAt.getTime() + 14 * 86_400_000));
    await purgeDueTranscripts(t.ctx);
    const calls = t.llm.calls.length;
    expect(await runDueJobs(t.ctx)).toMatchObject({ claimed: 1, done: 1, deferred: 0 });
    expect(t.llm.calls).toHaveLength(calls);
    expect((await interviewRow(t, fx.interviewId)).extractionStatus).toBe("skipped");
    expect(t.logger.entries).toContainEqual({ level: "info", event: "extraction_skipped", fields: { interview_id: fx.interviewId, reason: "transcript_gone" } });
  });
});

// The tools' purpose gets calls only in the test environment (llm/ceiling.ts), so these run there.
describe("runExtractionAttempts, for the AI testing tools", () => {
  let t: StagingTestContext;
  beforeAll(async () => {
    t = await createStagingTestContext();
  });
  beforeEach(async () => {
    await t.reset();
  });
  afterAll(async () => {
    await t.close();
  });

  const fx = { entries: sampleEntries(new Date("2026-11-02T14:55:00.000Z")) };
  const input = (chat: { entries: Parameters<typeof buildExtractionUserMessage>[0]["entries"] }) => ({
    context: "single_date" as const,
    entries: chat.entries,
    requesterFirstName: REQUESTER_NAME,
    logFields: { interview_id: "a-chat" },
  });

  it("changes only the model, effort, purpose and fallback switch of production's request", async () => {
    t.llm.setHandler("extraction_experiment", () => reply());
    const outcome = await runExtractionAttempts(t.ctx, input(fx), {
      model: "another-model",
      effort: "high",
      purpose: "extraction_experiment",
      serverSideFallback: false,
    });
    expect(outcome.kind).toBe("usable");
    const production = buildExtractionRequest(t.ctx.config, { context: "single_date", entries: fx.entries, retryNote: null });
    expect(t.llm.calls).toStrictEqual([{ ...production, model: "another-model", effort: "high", purpose: "extraction_experiment", serverSideFallback: false }]);
  });

  it("hands each attempt to onAttempt as it happens, with what was sent and what the server made of it", async () => {
    t.llm.setHandler("extraction_experiment", inTurn({ ok: false, reason: "timeout", latencyMs: 120_000 }, reply({ items: [item(), item({ code: "planning.late", confidence: 0.2 })] })));
    const seen: ExtractionAttemptRecord[] = [];
    const outcome = await runExtractionAttempts(t.ctx, input(fx), {
      model: "another-model",
      effort: "low",
      purpose: "extraction_experiment",
      onAttempt: async (attempt) => {
        seen.push(attempt);
      },
    });
    expect(seen).toHaveLength(2);
    expect(outcome).toMatchObject({ kind: "usable", attempts: seen });
    const promptChars = (n: number) => t.llm.calls[n]!.system.length + t.llm.calls[n]!.messages[0]!.content.length;
    expect(seen[0]).toEqual({
      attempt: 1,
      model: "another-model",
      effort: "low",
      purpose: "extraction_experiment",
      promptChars: promptChars(0),
      promptFingerprint: extractionPromptFingerprint(),
      result: { ok: false, reason: "timeout", latencyMs: 120_000 },
      judgement: { kind: "rejected", outcome: "llm_timeout", issues: [] },
    });
    expect(seen[1]).toMatchObject({ attempt: 2, promptChars: promptChars(1), result: { ok: true } });
    expect(seen[1]!.judgement).toMatchObject({ kind: "usable", safetyFlag: false, turningPointStage: "during" });
    if (outcome.kind !== "usable") throw new Error("expected a usable reply");
    expect(outcome.result).toMatchObject({ items: [expect.objectContaining({ code: "conversation.work_talk" })], dropped: 1 });
    expect(outcome.explained.dropped).toEqual([expect.objectContaining({ index: 1, reason: "low_confidence" })]);
  });

  it("defers over the hour's calls and for a refused setup, after recording the attempt, and gives up after two unusable replies", async () => {
    t.llm.setHandler("extraction_experiment", () => ({ ok: false, reason: "over_budget", latencyMs: 0 }));
    const seen: number[] = [];
    const settings = { model: "m", effort: "low" as const, purpose: "extraction_experiment" as const, onAttempt: async (a: ExtractionAttemptRecord) => void seen.push(a.attempt) };
    expect(await runExtractionAttempts(t.ctx, input(fx), settings)).toMatchObject({
      kind: "deferred",
      why: "over_budget",
      retryAt: new Date("2026-11-02T16:00:00.000Z"),
      configProblem: null,
    });
    t.llm.setHandler("extraction_experiment", () => ({ ...CONFIG_ERROR, configProblem: "model_not_found", httpStatus: 404 }));
    expect(await runExtractionAttempts(t.ctx, input(fx), settings)).toMatchObject({ kind: "deferred", why: "config_error", configProblem: "model_not_found" });
    t.llm.setHandler("extraction_experiment", () => "not json");
    const unusable = await runExtractionAttempts(t.ctx, input(fx), settings);
    expect(unusable.kind).toBe("unusable");
    expect(unusable.attempts).toHaveLength(EXTRACTION_ATTEMPTS);
    expect(seen).toEqual([1, 1, 1, 2]);
    expect(t.logger.entries.filter((e) => e.event === "extraction_reply_rejected").map((e) => e.fields)).toEqual([
      { interview_id: "a-chat", attempt: 1, problem: "not_json" },
      { interview_id: "a-chat", attempt: 2, problem: "not_json" },
    ]);
  });
});

describe("judgeExtractionResult", () => {
  const options = { requesterFirstName: REQUESTER_NAME, context: "single_date" as const };

  it("names a failed call, a reply that isn't JSON and a wrong shape, each with the note for the retry", () => {
    expect(judgeExtractionResult({ ok: false, reason: "max_tokens", latencyMs: 1 }, options)).toEqual({
      kind: "rejected",
      outcome: "llm_max_tokens",
      issues: [],
      note: "Your previous reply could not be used: it was cut off before the end, so keep paraphrases short. Reply again with only JSON that matches the schema.",
    });
    expect(judgeExtractionResult({ ok: true, text: "nope", model: "m", latencyMs: 1 }, options)).toMatchObject({ kind: "rejected", outcome: "not_json", issues: [] });
    const wrong = judgeExtractionResult({ ok: true, text: JSON.stringify({ safety_flag: false, items: [{ ...item(), confidence: "SECRET" }] }), model: "m", latencyMs: 1 }, options);
    expect(wrong).toMatchObject({ kind: "rejected", outcome: "wrong_shape", issues: ["items.0.confidence: invalid_type"] });
    expect(JSON.stringify(wrong)).not.toContain("SECRET");
  });

  it("explains a usable reply's themes, and drops every theme of a flagged one for the flag", () => {
    const usable = judgeExtractionResult({ ok: true, text: reply({ items: [item(), item()] }), model: "m", latencyMs: 1 }, options);
    expect(usable).toMatchObject({ kind: "usable", safetyFlag: false, turningPointStage: "during" });
    if (usable.kind !== "usable") throw new Error("expected usable");
    expect(usable.explained.kept).toHaveLength(1);
    expect(usable.explained.dropped).toEqual([expect.objectContaining({ index: 1, reason: "duplicate", duplicateOf: 0 })]);
    expect(usable).not.toHaveProperty("note");

    const flagged = judgeExtractionResult({ ok: true, text: reply({ safety_flag: true, items: [item(), item({ code: "planning.late" })] }), model: "m", latencyMs: 1 }, options);
    expect(flagged).toMatchObject({ kind: "usable", safetyFlag: true });
    if (flagged.kind !== "usable") throw new Error("expected usable");
    expect(flagged.explained.kept).toEqual([]);
    expect(flagged.explained.dropped.map((d) => d.reason)).toEqual(["safety_flag_set", "safety_flag_set"]);
  });
});

describe("why a chat gets no themes (skipReasonFor)", () => {
  it("gives the reasons in the order production checks them, which with extraction_flagged are TEST_SKIP_REASONS", () => {
    const sameReasons: Same<SkipReason | "extraction_flagged", TestSkipReason> = true;
    expect(sameReasons).toBe(true);
    const interview = {
      safetyFlag: false,
      selfHarmFlag: false,
      minorFlag: false,
      transcriptEnc: "sealed",
      transcriptDeletedAt: null,
      turns: 3,
    } as Parameters<typeof skipReasonFor>[0]["interview"];
    const subject = (fields: Partial<typeof interview>, more: { isShadow?: boolean; excludedReason?: string | null } = {}) =>
      skipReasonFor({ interview: { ...interview, ...fields }, isShadow: more.isShadow ?? false, excludedReason: more.excludedReason ?? null });
    expect(subject({})).toBeNull();
    expect(subject({ safetyFlag: true, minorFlag: true })).toBe("safety_flagged");
    expect(subject({ selfHarmFlag: true })).toBe("self_harm");
    expect(subject({ minorFlag: true })).toBe("minor");
    expect(subject({}, { excludedReason: "safety" })).toBe("excluded");
    expect(subject({}, { isShadow: true })).toBe("shadow");
    expect(subject({ transcriptEnc: null })).toBe("transcript_gone");
    expect(subject({ turns: 0 })).toBe("no_answers");
  });
});

describe("the extraction prompt's fingerprint", () => {
  it("is 12 hex characters of a hash over the fixed prompt, schema, user message frame and token room, the same every time", () => {
    const fingerprint = extractionPromptFingerprint();
    expect(fingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(extractionPromptFingerprint()).toBe(fingerprint);
    const expected = createHash("sha256")
      .update(
        JSON.stringify({
          system: EXTRACTION_SYSTEM_PROMPT,
          schema: EXTRACTION_JSON_SCHEMA,
          user: [buildExtractionUserMessage({ context: "single_date", entries: [] }), buildExtractionUserMessage({ context: "ended_after_dates", entries: [] })],
          maxTokens: EXTRACTION_MAX_TOKENS,
        }),
      )
      .digest("hex")
      .slice(0, 12);
    expect(fingerprint).toBe(expected);
  });
});
