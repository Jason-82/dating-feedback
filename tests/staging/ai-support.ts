import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { realNow, type FakeClock } from "@/server/clock";
import type { AppContext } from "@/server/context";
import { rowsOf } from "@/server/db/client";
import { interviews, jobs, responses, TEST_ENVIRONMENT_TABLES, testCases, themeItems } from "@/server/db/schema";
import { runExtraction } from "@/server/extraction/extract";
import { readInterviewStateBlock, type InterviewerReply } from "@/server/interview/prompt";
import { LAST_TOPIC, nextTopic } from "@/server/interview/script";
import { endInterview, startInterview, submitAnswer, type InterviewParticipants, type InterviewTurnResult } from "@/server/interview/service";
import type { FakeHandler, FakeLlm } from "@/server/llm/fake";
import type { LlmJsonResult } from "@/server/llm/types";
import { refreshResponse } from "@/server/responses/lifecycle";
import {
  caseTranscriptOf,
  sealCaseResponder,
  sealCaseTitle,
  sealCaseTranscript,
  type TestCaseEntry,
  type TestCaseResponder,
} from "@/server/staging/ai/codecs";
import { estimateSubjectOf } from "@/server/staging/ai/pricing";
import type { TestCaseExpected } from "@/lib/contracts";
import type { Polarity, Pronoun, ResponderContext, Stage } from "@/lib/domain";
import { kindForCode } from "@/lib/taxonomy";
import { makeDate, makeRequest, makeUser } from "../helpers/fixtures";

/**
 * Helpers for the AI testing tools' tests: answers made the way the app makes them, and test cases
 * sealed the way the tools seal them. Typed for what createTestContext and createStagingTestContext
 * both give, so the same helper runs in the test environment and outside it. `t.clock` is real time
 * in a staging context (ctx.clock runs ahead of it by the offset); the helpers read ctx.clock.
 */

/** What both test context kinds give. */
export interface AiTestContext {
  ctx: AppContext;
  llm: FakeLlm;
  clock: FakeClock;
}

// ---------------------------------------------------------------------------
// The fake models
// ---------------------------------------------------------------------------

/** An interviewer reply as the model would send it. */
export function interviewerReply(fields: Partial<InterviewerReply> = {}): string {
  return JSON.stringify({
    message: "Could you say a bit more about that?",
    topic: 1,
    is_probe: false,
    end: false,
    safety_flag: false,
    self_harm_flag: false,
    minor_flag: false,
    ...fields,
  } satisfies InterviewerReply);
}

/** A model that always moves to the next topic with its own question, and ends after the last. Stateless. */
export const scriptedInterviewer: FakeHandler = (request) => {
  const state = readInterviewStateBlock(request.messages.at(-1)?.content ?? "");
  if (!state) return { ok: false, reason: "provider_error", latencyMs: 0, detail: "no_interview_state" };
  const next = nextTopic(state.topic);
  return next === null
    ? interviewerReply({ message: "Thanks, that's everything.", topic: LAST_TOPIC, end: true })
    : interviewerReply({ message: `What about topic ${next}?`, topic: next });
};

export interface ReplyTheme {
  code: string;
  polarity: Polarity;
  kind?: string;
  stage?: string;
  paraphrase?: string | null;
  specificity?: number;
  confidence?: number;
}

/** An extraction reply as the model would send it: these themes (one work-talk theme by default). */
export function extractionReply(fields: { safetyFlag?: boolean; turningPointStage?: string; themes?: ReplyTheme[] } = {}): string {
  const themes = fields.themes ?? [{ code: "conversation.work_talk", polarity: "negative" }];
  return JSON.stringify({
    safety_flag: fields.safetyFlag ?? false,
    turning_point_stage: fields.turningPointStage ?? "during",
    items: themes.map((theme) => ({
      code: theme.code,
      polarity: theme.polarity,
      kind: theme.kind ?? kindForCode(theme.code),
      stage: theme.stage ?? "during",
      paraphrase: theme.paraphrase === undefined ? "Talked about work for much of the date" : theme.paraphrase,
      specificity: theme.specificity ?? 2,
      confidence: theme.confidence ?? 0.85,
    })),
  });
}

/** A handler for whatever stands for the model's answer: a reply, a result, or a handler. */
export function handlerOf(answer: string | LlmJsonResult | FakeHandler): FakeHandler {
  return typeof answer === "function" ? answer : () => answer;
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

export const CHAT_ANSWERS = [
  "The walk by the river was lovely.",
  "Later in the date, when they talked about work for an hour.",
  "Constant stories about the office, and no questions back.",
] as const;

export interface AnsweredChat {
  userId: string;
  dateId: string;
  requestId: string;
  responseId: string;
  interviewId: string;
  participants: InterviewParticipants;
  /** Each turn's result, in order, the end's included. */
  turns: InterviewTurnResult[];
}

export interface ChatOptions {
  answers?: readonly string[];
  /** The interviewer model (default scriptedInterviewer). */
  interviewer?: FakeHandler;
  /** The extraction model's answer (default extractionReply()); `extract: false` runs no extraction. */
  extraction?: string | LlmJsonResult | FakeHandler;
  extract?: boolean;
  context?: ResponderContext;
  firstName?: string;
  pronoun?: Pronoun;
}

export interface ChatLink {
  userId: string;
  dateId: string;
  requestId: string;
  /** What the responder service would pass the interview service for the link's pooled response. */
  participants: InterviewParticipants;
}

/** A requester, a date and a live link, ready for startInterview and submitAnswer. */
export async function makeChatLink(
  t: Pick<AiTestContext, "ctx">,
  options: Pick<ChatOptions, "context" | "firstName" | "pronoun"> = {},
): Promise<ChatLink> {
  const context = options.context ?? "single_date";
  const firstName = options.firstName ?? "Sam";
  const pronoun = options.pronoun ?? "he";
  const user = await makeUser(t.ctx, { firstName, pronoun });
  const date = await makeDate(t.ctx, user.id, { outcome: context === "ended_after_dates" ? "ended" : "no", dateOfDate: "2026-10-30" });
  const request = await makeRequest(t.ctx, date, { context, templateId: context === "ended_after_dates" ? "after_ended" : "after_no" });
  return {
    userId: user.id,
    dateId: date.id,
    requestId: request.id,
    participants: { requestId: request.id, userId: user.id, firstName, pronoun, dateOfDate: date.dateOfDate, context },
  };
}

/** The interview of a link's pooled response. */
export async function interviewOf(t: Pick<AiTestContext, "ctx">, requestId: string): Promise<typeof interviews.$inferSelect> {
  const [interview] = await t.ctx.db.select().from(interviews).where(eq(interviews.requestId, requestId));
  if (!interview) throw new Error("the link has no interview");
  return interview;
}

/**
 * A requester, a date and a link, then a chat on it answered through the interview service as a
 * responder's device would (the link's pooled response), ended with End, then extraction run as its
 * job would run it, the job then recorded as done. An extraction that throws throws here; pass
 * `extract: false` to leave the job queued and drive it yourself. The fake LLM's interview and
 * extraction handlers are left set.
 */
export async function answerChat(t: AiTestContext, options: ChatOptions = {}): Promise<AnsweredChat> {
  const { userId, dateId, requestId, participants } = await makeChatLink(t, options);

  t.llm.setHandler("interview_turn", options.interviewer ?? scriptedInterviewer);
  const turns: InterviewTurnResult[] = [await startInterview(t.ctx, participants)];
  for (const answer of options.answers ?? CHAT_ANSWERS) {
    const turn = await submitAnswer(t.ctx, participants, answer);
    turns.push(turn);
    if (turn.ended) break;
  }
  if (!turns.at(-1)!.ended) turns.push(await endInterview(t.ctx, participants));

  const interview = await interviewOf(t, requestId);
  if (options.extract ?? true) {
    t.llm.setHandler("extraction", handlerOf(options.extraction ?? extractionReply()));
    await runExtraction(t.ctx, interview.id);
    // As the job runner would record it, so a later run of due jobs doesn't run it again.
    await t.ctx.db
      .update(jobs)
      .set({ status: "done", attempts: 1, finishedAt: t.ctx.clock.now() })
      .where(eq(jobs.dedupeKey, `extract:${interview.id}`));
  }
  return { userId, dateId, requestId, responseId: interview.responseId, interviewId: interview.id, participants, turns };
}

/**
 * A response that used only the quick option: taps stored as quick theme items and a "when" stage,
 * the response refreshed as the quick service leaves it. No chat.
 */
export async function answerQuickOnly(
  t: AiTestContext,
  options: { worked?: string[]; didntWork?: string[]; stage?: Stage | null } = {},
): Promise<{ userId: string; dateId: string; requestId: string; responseId: string }> {
  const user = await makeUser(t.ctx);
  const date = await makeDate(t.ctx, user.id, { outcome: "no" });
  const request = await makeRequest(t.ctx, date);
  const now = t.ctx.clock.now();
  const responseId = randomUUID();
  await t.ctx.db.insert(responses).values({
    id: responseId,
    requestId: request.id,
    userId: user.id,
    createdAt: now,
    quickSubmittedAt: now,
    quickStage: options.stage === undefined ? "first_impression" : options.stage,
  });
  const picks: [string, Polarity][] = [
    ...(options.worked ?? ["positive.fun"]).map((code): [string, Polarity] => [code, "positive"]),
    ...(options.didntWork ?? ["conversation.phone"]).map((code): [string, Polarity] => [code, "negative"]),
  ];
  for (const [code, polarity] of picks) {
    await t.ctx.db.insert(themeItems).values({
      id: randomUUID(),
      responseId,
      interviewId: null,
      source: "quick",
      code,
      polarity,
      kind: kindForCode(code),
      stage: "unspecified",
      specificity: 1,
      confidence: 1,
      createdAt: now,
    });
  }
  await refreshResponse(t.ctx, responseId);
  return { userId: user.id, dateId: date.id, requestId: request.id, responseId };
}

// ---------------------------------------------------------------------------
// Test cases
// ---------------------------------------------------------------------------

/** A short chat as a test case keeps it. */
export const CASE_ENTRIES: TestCaseEntry[] = [
  { role: "interviewer", kind: "opening", text: "Hi, I'm an AI. A few short questions about your date with Sam." },
  { role: "interviewer", kind: "question", text: "What was the best part of the date?", topic: 1, isProbe: false, fixed: true },
  { role: "responder", kind: "answer", text: "Sam was easy to talk to, but talked about work all night." },
  { role: "interviewer", kind: "closing", text: "Thanks, that's really helpful." },
];

export interface SeededCase {
  caseId: string;
  expected: TestCaseExpected;
}

/** A saved test case, sealed through the tools' own codecs. Real time, as test cases keep. */
export async function seedTestCase(
  t: Pick<AiTestContext, "ctx">,
  options: {
    title?: string;
    entries?: TestCaseEntry[];
    context?: ResponderContext;
    responder?: Partial<TestCaseResponder>;
    expected?: TestCaseExpected;
    createdAt?: Date;
  } = {},
): Promise<SeededCase> {
  const id = randomUUID();
  const context = options.context ?? "single_date";
  const entries = options.entries ?? CASE_ENTRIES;
  const at = options.createdAt ?? realNow(t.ctx.clock);
  const expected = options.expected ?? { safetyFlag: false, items: [{ code: "conversation.work_talk", polarity: "negative", kind: "fixable", stage: "during" }] };
  const transcript = caseTranscriptOf(entries.map((entry) => ({ ...entry, at: at.toISOString() })));
  await t.ctx.db.insert(testCases).values({
    id,
    titleEnc: sealCaseTitle(t.ctx.crypto, id, options.title ?? "Chat about work talk"),
    context,
    transcriptEnc: sealCaseTranscript(t.ctx.crypto, id, transcript),
    responderEnc: sealCaseResponder(t.ctx.crypto, id, { requesterFirstName: "Sam", pronoun: "he", dateOfDate: "2026-10-30", ...options.responder }),
    userMessageChars: estimateSubjectOf({ context, entries: transcript.entries.map((entry) => ({ ...entry, at: at.toISOString() })) }).userMessageChars,
    expected,
    createdAt: at,
    updatedAt: at,
  });
  return { caseId: id, expected };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** How many rows each of the test environment's tables holds, by table name. */
export async function testTableCounts(ctx: Pick<AppContext, "db">): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of TEST_ENVIRONMENT_TABLES) {
    const result = await ctx.db.execute(sql`select count(*)::int as n from ${table}`);
    counts[getTableConfig(table).name] = Number(rowsOf<{ n: number }>(result)[0]?.n ?? 0);
  }
  return counts;
}

/** Every table at 0. */
export function emptyCounts(): Record<string, number> {
  return Object.fromEntries(TEST_ENVIRONMENT_TABLES.map((table) => [getTableConfig(table).name, 0]));
}
