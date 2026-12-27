import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createFieldCrypto } from "@/server/crypto/fields";
import { testExtractionAttempts, testInterviewSteps, testLlmCalls, themeItems } from "@/server/db/schema";
import { EXTRACTION_ATTEMPTS } from "@/server/extraction/extract";
import {
  attemptOutcomeOf,
  attemptRowFromEvent,
  callLogRow,
  caseResultAttempt,
  caseResultAttemptsOf,
  caseResultOutputOf,
  caseTranscriptOf,
  isUnreadable,
  openAttemptItems,
  openCaseMustNotAppear,
  openCaseNotes,
  openCaseOriginal,
  openCaseResponder,
  openCaseTitle,
  openCaseTranscript,
  openGradeNotes,
  openRawReply,
  openResultOutput,
  openStepReplies,
  plainAttemptOf,
  sanitizeErrorClass,
  sealAttemptItems,
  sealCaseMustNotAppear,
  sealCaseNotes,
  sealCaseOriginal,
  sealCaseResponder,
  sealCaseTitle,
  sealCaseTranscript,
  sealGradeNotes,
  sealRawReply,
  sealResultOutput,
  sealStepReplies,
  TEST_AAD,
  UNREADABLE,
  usageFromColumns,
  type PlainAttempt,
} from "@/server/staging/ai/codecs";
import { callView, caseAttemptsView, chatStepOf, droppedItemView, plainAttemptView, storedItemView } from "@/server/staging/ai/views";
import type { ExplainedItems, ExtractionAttemptEvent, ExtractionJudgement, RecordedCall } from "@/server/test-recorder";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeAnsweredLink, makeUser } from "../helpers/fixtures";
import { makeItem, PARAPHRASE_TEXT } from "../retention/support";

/**
 * How the AI testing tools' tables hold content (src/server/staging/ai/codecs.ts): every encrypted
 * column round-trips, holds no plaintext, is bound to its row and column, and opens as null or
 * UNREADABLE instead of throwing; the rows built from the recorder's events map outcomes and tokens.
 * Then the reading side (views.ts): what the pages are given from those rows.
 */

const crypto = createFieldCrypto([{ kid: "test", key: Buffer.alloc(32, 3) }]);
const SENTINEL = "Sentinel-Plaintext-Bookshop-7731";

const explained: ExplainedItems = {
  kept: [
    {
      index: 0,
      item: { code: "conversation.work_talk", polarity: "negative", kind: "fixable", stage: "during", paraphrase: `Talked about ${SENTINEL}`, specificity: 2, confidence: 0.9 },
    },
  ],
  dropped: [
    {
      index: 1,
      item: { code: "made.up", polarity: "negative", kind: "fixable", stage: "during", paraphrase: SENTINEL, specificity: 1, confidence: 0.8 },
      reason: "unknown_code",
      normalizedCode: null,
      duplicateOf: null,
    },
  ],
};

const plainAttempt: PlainAttempt = {
  id: randomUUID(),
  runId: randomUUID(),
  attempt: 1,
  at: "2026-11-20T10:00:00.000Z",
  model: "a-model",
  servedModel: "a-model",
  effort: "medium",
  extractionVersion: "extraction-test",
  promptFingerprint: "abc123",
  promptChars: 1000,
  outcome: "usable",
  configProblem: null,
  httpStatus: null,
  issues: [],
  latencyMs: 1200,
  fallbackUsed: false,
  usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 30 },
  safetyFlag: false,
  turningPointStage: "during",
  rawReply: `{"note":"${SENTINEL}"}`,
  items: explained,
  unreadable: false,
};

/** Each encrypted column: a value, how it is sealed and how it is opened. */
const COLUMNS = [
  { name: "step replies", value: [`${SENTINEL} one`, `${SENTINEL} two`], seal: sealStepReplies, open: openStepReplies },
  { name: "raw reply", value: `{"items":[],"x":"${SENTINEL}"}`, seal: sealRawReply, open: openRawReply },
  { name: "attempt items", value: explained, seal: sealAttemptItems, open: openAttemptItems },
  { name: "grade notes", value: `Notes about ${SENTINEL}`, seal: sealGradeNotes, open: openGradeNotes },
  { name: "case title", value: `Chat from ${SENTINEL}`, seal: sealCaseTitle, open: openCaseTitle },
  {
    name: "case transcript",
    value: caseTranscriptOf([
      { role: "interviewer", kind: "question", text: "What stood out?", topic: 1, isProbe: false, fixed: true, at: "2026-11-20T10:00:00.000Z" },
      { role: "responder", kind: "answer", text: SENTINEL, at: "2026-11-20T10:01:00.000Z" },
    ]),
    seal: sealCaseTranscript,
    open: openCaseTranscript,
  },
  { name: "case responder", value: { requesterFirstName: SENTINEL, pronoun: "they" as const, dateOfDate: "2026-11-01" }, seal: sealCaseResponder, open: openCaseResponder },
  { name: "case must-not-appear words", value: [SENTINEL, `the ${SENTINEL} on the corner`], seal: sealCaseMustNotAppear, open: openCaseMustNotAppear },
  { name: "case notes", value: `More about ${SENTINEL}`, seal: sealCaseNotes, open: openCaseNotes },
  { name: "case original", value: { v: 1 as const, attempts: [plainAttempt] }, seal: sealCaseOriginal, open: openCaseOriginal },
  {
    name: "result output",
    value: { rawReplies: [null, `{"x":"${SENTINEL}"}`], kept: explained.kept, dropped: explained.dropped, safetyFlag: false, turningPointStage: "during" as const },
    seal: sealResultOutput,
    open: openResultOutput,
  },
  {
    name: "result output with the words found in it",
    value: { rawReplies: ["{}"], kept: [], dropped: [], safetyFlag: false, turningPointStage: null, foundWords: [{ phrase: SENTINEL, stored: true }] },
    seal: sealResultOutput,
    open: openResultOutput,
  },
] as const;

type AnyColumn = { name: string; value: unknown; seal: (c: typeof crypto, id: string, v: never) => string | null; open: (c: typeof crypto, id: string, e: string | null) => unknown };

describe("every encrypted column", () => {
  it.each(COLUMNS as readonly AnyColumn[])("$name round-trips, with no plaintext in its ciphertext", ({ value, seal, open }) => {
    const id = randomUUID();
    const envelope = seal(crypto, id, value as never);
    expect(envelope).toMatch(/^v1\./);
    expect(envelope).not.toContain(SENTINEL);
    expect(envelope).not.toContain("Sentinel");
    expect(open(crypto, id, envelope)).toEqual(value);
  });

  it.each(COLUMNS as readonly AnyColumn[])("$name opens as unreadable under another row's id, and null as null", ({ value, seal, open }) => {
    const envelope = seal(crypto, randomUUID(), value as never);
    expect(open(crypto, randomUUID(), envelope)).toBe(UNREADABLE);
    expect(open(crypto, randomUUID(), null)).toBeNull();
    expect(open(crypto, randomUUID(), "not an envelope")).toBe(UNREADABLE);
  });

  it("can't be opened as another column, even of the same row and table", () => {
    const id = randomUUID();
    expect(openCaseNotes(crypto, id, sealCaseTitle(crypto, id, SENTINEL))).toBe(UNREADABLE);
    expect(openRawReply(crypto, id, sealGradeNotes(crypto, id, SENTINEL))).toBe(UNREADABLE);
    expect(openAttemptItems(crypto, id, sealRawReply(crypto, id, JSON.stringify(explained)))).toBe(UNREADABLE);
  });

  it("is unreadable when what it holds isn't its shape, and never throws content", () => {
    const id = randomUUID();
    const wrongShape = crypto.encryptJson({ kept: SENTINEL }, { ...TEST_AAD.attemptItems, id });
    expect(openAttemptItems(crypto, id, wrongShape)).toBe(UNREADABLE);
    const notJson = crypto.encrypt(`not json ${SENTINEL}`, { ...TEST_AAD.caseTranscript, id });
    expect(openCaseTranscript(crypto, id, notJson)).toBe(UNREADABLE);
    expect(isUnreadable(UNREADABLE)).toBe(true);
    expect(isUnreadable({ unreadable: false })).toBe(false);
  });

  it("binds each ciphertext to table:column:id, the column named without _enc", () => {
    const id = randomUUID();
    expect(crypto.decrypt(sealGradeNotes(crypto, id, SENTINEL), { table: "test_grades", column: "notes", id })).toBe(SENTINEL);
    const replies = sealStepReplies(crypto, id, [SENTINEL]);
    expect(crypto.decryptJson(replies!, { table: "test_interview_steps", column: "replies", id })).toEqual([SENTINEL]);
  });

  it("stores no ciphertext for an empty list", () => {
    expect(sealStepReplies(crypto, randomUUID(), [])).toBeNull();
  });

  it("keeps a chat's entries without their times", () => {
    const transcript = caseTranscriptOf([{ role: "responder", kind: "answer", text: "hi", at: "2026-11-20T10:00:00.000Z" }]);
    expect(transcript).toEqual({ v: 1, entries: [{ role: "responder", kind: "answer", text: "hi" }] });
  });
});

const okCall = (overrides: Partial<RecordedCall> = {}): RecordedCall => ({
  ok: true,
  failure: null,
  configProblem: null,
  httpStatus: null,
  errorClass: null,
  latencyMs: 1234.6,
  servedModel: "served-model",
  usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 900 },
  fallbackUsed: false,
  text: `{"items":[],"x":"${SENTINEL}"}`,
  ...overrides,
});
const failedCall = (failure: RecordedCall["failure"], overrides: Partial<RecordedCall> = {}): RecordedCall =>
  okCall({ ok: false, failure, servedModel: null, usage: null, text: null, ...overrides });
const usable: ExtractionJudgement = { kind: "usable", safetyFlag: false, turningPointStage: "goodbye", explained };
const rejected = (outcome: Exclude<ExtractionJudgement, { kind: "usable" }>["outcome"], issues: string[] = []): ExtractionJudgement => ({ kind: "rejected", outcome, issues });

function event(call: RecordedCall, judgement: ExtractionJudgement, interviewId: string = randomUUID()): ExtractionAttemptEvent {
  return {
    interviewId,
    experimentId: null,
    runId: randomUUID(),
    attempt: 1,
    model: "a-model",
    effort: "medium",
    purpose: "extraction",
    extractionVersion: "extraction-test",
    promptFingerprint: "abc123",
    promptChars: 4321,
    call,
    judgement,
  };
}

describe("an extraction attempt's row", () => {
  it("maps the outcome: usable, the judged problem, or llm_<reason> for a failed call", () => {
    expect(attemptOutcomeOf(okCall(), usable)).toBe("usable");
    expect(attemptOutcomeOf(okCall(), rejected("not_json"))).toBe("not_json");
    expect(attemptOutcomeOf(okCall(), rejected("wrong_shape"))).toBe("wrong_shape");
    for (const failure of ["refusal", "timeout", "max_tokens", "provider_error", "empty", "over_budget", "config_error"] as const) {
      expect(attemptOutcomeOf(failedCall(failure), rejected(`llm_${failure}`))).toBe(`llm_${failure}`);
    }
  });

  it("seals the reply and the themes of a usable attempt, with its counts, flag and tokens", () => {
    const id = randomUUID();
    const row = attemptRowFromEvent(crypto, event(okCall(), usable), { id, createdAt: new Date("2026-11-20T10:00:00.000Z") });
    expect(row).toMatchObject({
      id,
      outcome: "usable",
      servedModel: "served-model",
      promptChars: 4321,
      safetyFlag: false,
      turningPointStage: "goodbye",
      keptCount: 1,
      droppedCount: 1,
      issues: null,
      latencyMs: 1235,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 900,
    });
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(openRawReply(crypto, id, row.rawReplyEnc ?? null)).toBe(okCall().text);
    expect(openAttemptItems(crypto, id, row.itemsEnc ?? null)).toEqual(explained);
  });

  it("keeps a cut-off reply's text, a rejected reply's issues, and nothing of a failed call", () => {
    const cutOff = attemptRowFromEvent(crypto, event(failedCall("max_tokens", { text: `{"partial":"${SENTINEL}` }), rejected("llm_max_tokens")), {
      id: randomUUID(),
      createdAt: new Date(),
    });
    expect(cutOff).toMatchObject({ outcome: "llm_max_tokens", itemsEnc: null, keptCount: null, safetyFlag: null });
    expect(cutOff.rawReplyEnc).toEqual(expect.any(String));

    const wrongShape = attemptRowFromEvent(crypto, event(okCall(), rejected("wrong_shape", ["items.0.code: invalid_type"])), { id: randomUUID(), createdAt: new Date() });
    expect(wrongShape).toMatchObject({ outcome: "wrong_shape", issues: ["items.0.code: invalid_type"], itemsEnc: null });

    const config = attemptRowFromEvent(
      crypto,
      event(failedCall("config_error", { configProblem: "account_on_hold", httpStatus: 400 }), rejected("llm_config_error")),
      { id: randomUUID(), createdAt: new Date() },
    );
    expect(config).toMatchObject({ outcome: "llm_config_error", configProblem: "account_on_hold", httpStatus: 400, rawReplyEnc: null, itemsEnc: null, inputTokens: null });
  });
});

describe("the content-free model-call log row", () => {
  it("holds what the call was for and how it went, never its text", () => {
    const row = callLogRow({ purpose: "interview_turn", model: "a-model", effort: "low" }, okCall(), new Date("2026-11-20T10:00:00.000Z"));
    expect(row).toMatchObject({ purpose: "interview_turn", model: "a-model", servedModel: "served-model", effort: "low", outcome: "ok", errorClass: null, inputTokens: 100 });
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(Object.keys(row).sort()).toEqual(
      [
        "id",
        "calledAt",
        "purpose",
        "model",
        "servedModel",
        "effort",
        "outcome",
        "configProblem",
        "errorClass",
        "httpStatus",
        "fallbackUsed",
        "latencyMs",
        "inputTokens",
        "outputTokens",
        "cacheReadTokens",
        "cacheWriteTokens",
      ].sort(),
    );
    const failed = callLogRow({ purpose: "extraction", model: "a-model", effort: "medium" }, failedCall("provider_error", { httpStatus: 529, errorClass: "OverloadedError:529 <x>" }), new Date());
    expect(failed).toMatchObject({ outcome: "provider_error", httpStatus: 529, errorClass: "OverloadedError:529x", inputTokens: null });
  });

  it("reduces an error class to safe characters, at most 80", () => {
    expect(sanitizeErrorClass("APIError:500 \"quoted\" text")).toBe("APIError:500quotedtext");
    expect(sanitizeErrorClass("x".repeat(100))).toHaveLength(80);
    expect(sanitizeErrorClass("")).toBeNull();
    expect(sanitizeErrorClass("   ")).toBeNull();
    expect(sanitizeErrorClass(null)).toBeNull();
  });
});

describe("a test-case result's attempts and output", () => {
  const records = [
    { attempt: 1, model: "a-model", effort: "high" as const, promptChars: 500, call: okCall({ text: "not json" }), judgement: rejected("not_json") },
    { attempt: 2, model: "a-model", effort: "high" as const, promptChars: 520, call: okCall(), judgement: usable },
  ];

  it("keeps each attempt without its text", () => {
    const attempts = records.map(caseResultAttempt);
    expect(attempts.map((a) => a.outcome)).toEqual(["not_json", "usable"]);
    expect(JSON.stringify(attempts)).not.toContain(SENTINEL);
    expect(JSON.stringify(attempts)).not.toContain("not json");
    expect(caseResultAttemptsOf(JSON.parse(JSON.stringify(attempts)))).toEqual(attempts);
    expect(caseResultAttemptsOf([{ attempt: "x" }, ...attempts, null])).toEqual(attempts);
    expect(caseResultAttemptsOf("nope")).toEqual([]);
  });

  it("seals each reply in order, and what the last usable attempt kept", () => {
    expect(caseResultOutputOf(records)).toEqual({
      rawReplies: ["not json", okCall().text],
      kept: explained.kept,
      dropped: explained.dropped,
      safetyFlag: false,
      turningPointStage: "goodbye",
    });
    expect(caseResultOutputOf([records[0]!])).toEqual({ rawReplies: ["not json"], kept: null, dropped: null, safetyFlag: null, turningPointStage: null });
  });
});

describe("the rows in the database", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset();
  });
  afterAll(async () => {
    await t.close();
  });

  it("pass the tables' checks and read back as they were written", async () => {
    const user = await makeUser(t.ctx);
    const { response } = await makeAnsweredLink(t.ctx, user.id, { items: [{ code: "positive.fun", polarity: "positive", source: "interview" }] });
    const id = randomUUID();
    const createdAt = t.clock.now();
    await t.ctx.db.insert(testExtractionAttempts).values(attemptRowFromEvent(t.ctx.crypto, event(okCall(), usable, response.interviewId!), { id, createdAt }));
    const [row] = await t.ctx.db.select().from(testExtractionAttempts).where(eq(testExtractionAttempts.id, id));
    expect(plainAttemptOf(t.ctx.crypto, row!)).toMatchObject({
      id,
      at: createdAt.toISOString(),
      outcome: "usable",
      rawReply: okCall().text,
      items: explained,
      usage: okCall().usage,
      unreadable: false,
    });

    const log = callLogRow({ purpose: "model_check", model: "a-model", effort: "low" }, failedCall("config_error", { configProblem: "billing", httpStatus: 402 }), createdAt);
    await t.ctx.db.insert(testLlmCalls).values(log);
    const [call] = await t.ctx.db.select().from(testLlmCalls);
    expect(callView(call!)).toMatchObject({ id: log.id, purpose: "model_check", outcome: "config_error", configProblem: "billing", httpStatus: 402, usage: null, cost: { usd: null } });
  });

  it("allow as many attempts as extraction makes, and no more", async () => {
    expect(EXTRACTION_ATTEMPTS).toBe(2);
    const user = await makeUser(t.ctx);
    const { response } = await makeAnsweredLink(t.ctx, user.id, { items: [{ code: "positive.fun", polarity: "positive", source: "interview" }] });
    const row = (attempt: number) => ({ ...attemptRowFromEvent(t.ctx.crypto, event(okCall(), usable, response.interviewId!), { id: randomUUID(), createdAt: t.clock.now() }), attempt });
    await t.ctx.db.insert(testExtractionAttempts).values(row(EXTRACTION_ATTEMPTS));
    await expect(t.ctx.db.insert(testExtractionAttempts).values(row(EXTRACTION_ATTEMPTS + 1))).rejects.toThrow();
    await expect(t.ctx.db.insert(testExtractionAttempts).values(row(0))).rejects.toThrow();
  });

  it("read token counts back only when input and output were both recorded", () => {
    expect(usageFromColumns({ inputTokens: 1, outputTokens: 2, cacheReadTokens: null, cacheWriteTokens: null })).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(usageFromColumns({ inputTokens: 1, outputTokens: null, cacheReadTokens: 3, cacheWriteTokens: 4 })).toBeNull();
  });
});

describe("the views built on them", () => {
  const view = (attempt: PlainAttempt) => plainAttemptView(attempt, { source: "app", currentFingerprint: "abc123" });
  const draft = (paraphrase: string | null) => ({ ...explained.kept[0]!.item, paraphrase });
  const withReply = (paraphrase: unknown, scrubbed: string | null): PlainAttempt => ({
    ...plainAttempt,
    rawReply: JSON.stringify({ safety_flag: false, items: [{ paraphrase }] }),
    items: { kept: [{ index: 0, item: draft(scrubbed) }], dropped: [] },
  });

  it("says what the scrub did to each kept summary, from the reply as the AI wrote it", () => {
    expect(view(withReply("Talked about work a lot", "Talked about work a lot")).kept?.[0]?.paraphraseChange).toBe("same");
    expect(view(withReply("  Talked about work a lot ", "Talked about work a lot")).kept?.[0]?.paraphraseChange).toBe("same");
    expect(view(withReply("Talked about Alex's work", "Talked about work")).kept?.[0]?.paraphraseChange).toBe("changed");
    expect(view(withReply("Met at Blue Bottle on 5th", null)).kept?.[0]?.paraphraseChange).toBe("removed");
    expect(view(withReply("", null)).kept?.[0]?.paraphraseChange).toBe("none");
    expect(view(withReply(null, null)).kept?.[0]?.paraphraseChange).toBe("none");
    expect(view({ ...withReply("x", "x"), rawReply: "not json" }).kept?.[0]?.paraphraseChange).toBeNull();
    expect(view({ ...withReply("x", "x"), rawReply: null }).kept?.[0]?.paraphraseChange).toBeNull();
  });

  it("shows an attempt's model, cost, prompt and themes", () => {
    const shown = view(plainAttempt);
    expect(shown).toMatchObject({ id: plainAttempt.id, source: "app", modelLabel: "a-model", promptIsCurrent: true, unreadable: false });
    expect(shown.kept?.[0]).toMatchObject({ index: 0, code: "conversation.work_talk", line: "Talked about work a lot" });
    expect(shown.dropped?.[0]).toMatchObject({ index: 1, reason: "unknown_code", line: null, wrote: { code: "made.up", paraphrase: SENTINEL } });
    expect(plainAttemptView(plainAttempt, { source: "experiment", currentFingerprint: "other" }).promptIsCurrent).toBe(false);
  });

  it("gives a dropped theme the taxonomy's line only for a known code on a real side", () => {
    const dropped = (normalizedCode: string | null, polarity: string) =>
      droppedItemView({ ...explained.dropped[0]!, normalizedCode, item: { ...explained.dropped[0]!.item, polarity } });
    expect(dropped("conversation.humor", "positive").line).toBe("Funny");
    expect(dropped("conversation.humor", "sideways").line).toBeNull();
    expect(dropped(null, "positive").line).toBeNull();
  });

  it("lines a test-case result's replies up with its attempts, and its themes with the last usable one", () => {
    const records = [
      { attempt: 1, model: "a-model", effort: "low" as const, promptChars: 10, call: okCall({ text: "first" }), judgement: rejected("not_json") },
      { attempt: 2, model: "a-model", effort: "low" as const, promptChars: 10, call: okCall({ text: "second" }), judgement: usable },
    ];
    const input = {
      resultId: "result-1",
      run: { id: "run-1", extractionVersion: "extraction-test", promptFingerprint: "abc123" },
      at: new Date("2026-11-20T10:00:00.000Z"),
      currentFingerprint: "abc123",
      attempts: records.map(caseResultAttempt),
    };
    const views = caseAttemptsView({ ...input, output: caseResultOutputOf(records) });
    expect(views.map((v) => [v.id, v.runId, v.source, v.rawReply, v.kept?.length ?? null, v.safetyFlag])).toEqual([
      ["result-1:1", "run-1", "test_case", "first", null, null],
      ["result-1:2", "run-1", "test_case", "second", 1, false],
    ]);
    const unreadable = caseAttemptsView({ ...input, output: UNREADABLE });
    expect(unreadable.every((v) => v.unreadable && v.rawReply === null && v.kept === null)).toBe(true);
  });
});

describe("rows read back for the pages", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset();
  });
  afterAll(async () => {
    await t.close();
  });

  it("decrypts a stored theme's summary, and says when the 90-day purge took it", async () => {
    const user = await makeUser(t.ctx);
    const { response } = await makeAnsweredLink(t.ctx, user.id, { items: [{ code: "positive.fun", polarity: "positive", source: "interview" }] });
    const kept = await makeItem(t.ctx, response.id, { interviewId: response.interviewId, paraphrasePurgeAfter: t.clock.now() });
    const purged = await makeItem(t.ctx, response.id, { interviewId: response.interviewId, paraphrasePurgeAfter: t.clock.now() });
    await t.ctx.db.update(themeItems).set({ paraphraseEnc: null }).where(eq(themeItems.id, purged.id));
    const rows = await t.ctx.db.select().from(themeItems).where(eq(themeItems.responseId, response.id));
    const shown = Object.fromEntries(rows.map((row) => [row.id, storedItemView(t.ctx, row)]));
    expect(shown[kept.id]).toMatchObject({ themeItemId: kept.id, paraphrase: PARAPHRASE_TEXT, paraphraseDeleted: false, index: null, paraphraseChange: null });
    expect(shown[purged.id]).toMatchObject({ paraphrase: null, paraphraseDeleted: true });
    const quick = rows.find((row) => row.id !== kept.id && row.id !== purged.id)!;
    expect(shown[quick.id]).toMatchObject({ paraphrase: null, paraphraseDeleted: false, line: "Fun to be with" });
  });

  it("reads a step back for chatLines with its unused replies opened, leaving out a malformed attempt note", async () => {
    const user = await makeUser(t.ctx);
    const { response } = await makeAnsweredLink(t.ctx, user.id, { items: [{ code: "positive.fun", polarity: "positive", source: "interview" }] });
    const id = randomUUID();
    const good = { outcome: "invalid" as const, problem: "too_long", configProblem: null, latencyMs: 700, servedModel: "a-model", usage: null };
    await t.ctx.db.insert(testInterviewSteps).values({
      id,
      interviewId: response.interviewId!,
      entryIndex: 3,
      decision: "script_question",
      replaced: "model_failed",
      attempts: [good, { outcome: "nonsense" } as never],
      repliesEnc: sealStepReplies(t.ctx.crypto, id, [SENTINEL]),
      createdAt: t.clock.now(),
    });
    const [row] = await t.ctx.db.select().from(testInterviewSteps);
    expect(chatStepOf(t.ctx, row!)).toEqual({ entryIndex: 3, decision: "script_question", replaced: "model_failed", attempts: [good], rejectedReplies: [SENTINEL] });
    expect(chatStepOf(t.ctx, { ...row!, repliesEnc: sealStepReplies(t.ctx.crypto, randomUUID(), ["x"]) }).rejectedReplies).toEqual([]);
  });
});
