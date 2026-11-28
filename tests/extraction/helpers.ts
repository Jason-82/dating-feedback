import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { interviews, responses, safetyReports, themeItems } from "@/server/db/schema";
import { encryptTranscript, type TranscriptEntry } from "@/server/interview/transcript";
import type { FakeHandler } from "@/server/llm/fake";
import type { LlmJsonResult } from "@/server/llm/types";
import type { ResponderContext } from "@/lib/domain";
import type { TestContext } from "../helpers/context";
import { makeDate, makeRequest, makeUser } from "../helpers/fixtures";

/**
 * Fixtures for extraction tests: an ended interview with an encrypted transcript, inserted directly
 * so these tests don't depend on the interview service.
 */

export const REQUESTER_NAME = "Alex";

/** Responder answers with content the scrubber and the logs must never leak. */
export const ANSWERS = {
  best: "Alex was really easy to talk to at the start and we laughed a lot.",
  turn: "Later in the date, when Alex talked about work for most of an hour.",
  detail: "Constant stories about the office and the boss, and Alex never asked me a single question back.",
} as const;

export function interviewerEntry(text: string, kind: TranscriptEntry["kind"], at: Date, topic?: number): TranscriptEntry {
  return { role: "interviewer", text, kind, at: at.toISOString(), ...(topic ? { topic, isProbe: false } : {}) };
}

export function answerEntry(text: string, at: Date): TranscriptEntry {
  return { role: "responder", text, kind: "answer", at: at.toISOString() };
}

/** A typical chat: opening, three answers to three questions, the "done" command and the closing. */
export function sampleEntries(at: Date, answers: readonly string[] = [ANSWERS.best, ANSWERS.turn, ANSWERS.detail]): TranscriptEntry[] {
  const questions = [
    "What was the best part of the date?",
    "Was there a moment your interest changed: before you met, early on, later in the date, the goodbye, or the texting after?",
    "What did that look like?",
  ];
  const entries: TranscriptEntry[] = [
    interviewerEntry(`Hi, I'm an AI. I'll ask a few short questions about your date with ${REQUESTER_NAME}.`, "opening", at),
  ];
  answers.forEach((answer, index) => {
    entries.push(interviewerEntry(questions[index] ?? "Anything else?", "question", at, Math.min(index + 1, 7)));
    entries.push(answerEntry(answer, at));
  });
  entries.push({ role: "responder", text: "done", kind: "command", at: at.toISOString() });
  entries.push(interviewerEntry("Thanks, that's really helpful.", "closing", at));
  return entries;
}

export interface InterviewFixture {
  userId: string;
  requestId: string;
  responseId: string;
  interviewId: string;
  entries: TranscriptEntry[];
  endedAt: Date;
}

export interface InterviewFixtureOptions {
  firstName?: string | null;
  context?: ResponderContext;
  entries?: TranscriptEntry[];
  /** Responder content turns; defaults to the number of answers in `entries`. */
  turns?: number;
  /** Null leaves the interview open. Defaults to two minutes before now. */
  endedAt?: Date | null;
  extractionStatus?: "pending" | "queued" | "done" | "failed" | "skipped";
  safetyFlag?: boolean;
  selfHarmFlag?: boolean;
  minorFlag?: boolean;
  /** The transcript was already deleted. */
  transcriptGone?: boolean;
  transcriptPurgeAfter?: Date | null;
  shadow?: boolean;
  excludedReason?: "safety" | "self_harm" | "minor" | null;
  /** The responder also sent the quick option at this time, with one tap stored as a theme item. */
  quickSubmittedAt?: Date;
}

/** A requester, a date, a link, a response and an ended interview waiting for extraction. */
export async function makeEndedInterview(t: TestContext, options: InterviewFixtureOptions = {}): Promise<InterviewFixture> {
  const now = t.clock.now();
  const context = options.context ?? "single_date";
  const user = await makeUser(t.ctx, { firstName: options.firstName === undefined ? REQUESTER_NAME : options.firstName });
  const date = await makeDate(t.ctx, user.id, { outcome: context === "ended_after_dates" ? "ended" : "no" });
  const request = await makeRequest(t.ctx, date, { context });
  const endedAt = options.endedAt === undefined ? new Date(now.getTime() - 2 * 60_000) : options.endedAt;
  const startedAt = new Date((endedAt ?? now).getTime() - 3 * 60_000);
  const entries = options.entries ?? sampleEntries(startedAt);

  const responseId = randomUUID();
  await t.ctx.db.insert(responses).values({
    id: responseId,
    requestId: request.id,
    userId: user.id,
    isShadow: options.shadow ?? false,
    createdAt: startedAt,
    quickSubmittedAt: options.quickSubmittedAt ?? null,
    excludedReason: options.excludedReason ?? null,
  });
  if (options.quickSubmittedAt) {
    await t.ctx.db.insert(themeItems).values({
      id: randomUUID(),
      responseId,
      interviewId: null,
      source: "quick",
      code: "positive.fun",
      polarity: "positive",
      kind: "fixable",
      stage: "unspecified",
      specificity: 1,
      confidence: 1,
      createdAt: options.quickSubmittedAt,
    });
  }

  const interviewId = randomUUID();
  const gone = options.transcriptGone ?? false;
  await t.ctx.db.insert(interviews).values({
    id: interviewId,
    responseId,
    requestId: request.id,
    promptVersion: "interviewer-v1",
    context,
    startedAt,
    endedAt,
    endReason: endedAt ? "responder_done" : null,
    turns: options.turns ?? entries.filter((e) => e.role === "responder" && e.kind === "answer").length,
    state: {},
    transcriptEnc: gone ? null : encryptTranscript(t.ctx.crypto, interviewId, { v: 1, entries }),
    transcriptDeletedAt: gone ? now : null,
    transcriptPurgeAfter:
      options.transcriptPurgeAfter === undefined ? (gone || !endedAt ? null : new Date(endedAt.getTime() + 14 * 86_400_000)) : options.transcriptPurgeAfter,
    safetyFlag: options.safetyFlag ?? false,
    selfHarmFlag: options.selfHarmFlag ?? false,
    minorFlag: options.minorFlag ?? false,
    extractionStatus: options.extractionStatus ?? (endedAt ? "queued" : "pending"),
  });
  return { userId: user.id, requestId: request.id, responseId, interviewId, entries, endedAt: endedAt ?? now };
}

// ---------------------------------------------------------------------------
// Model replies
// ---------------------------------------------------------------------------

export interface ReplyItem {
  code: unknown;
  polarity: unknown;
  kind: unknown;
  stage: unknown;
  paraphrase: unknown;
  specificity: unknown;
  confidence: unknown;
}

export function item(overrides: Partial<ReplyItem> = {}): ReplyItem {
  return {
    code: "conversation.work_talk",
    polarity: "negative",
    kind: "fixable",
    stage: "during",
    paraphrase: "Talked about work for much of the date",
    specificity: 2,
    confidence: 0.85,
    ...overrides,
  };
}

/**
 * A handler that returns each reply in turn, the last one repeating. (The fake LLM's own call index
 * counts across every test in a file, so tests can't rely on it starting at 0.)
 */
export function inTurn(...replies: (string | LlmJsonResult)[]): FakeHandler {
  let calls = 0;
  return () => replies[Math.min(calls++, replies.length - 1)]!;
}

export function reply(fields: { safety_flag?: unknown; turning_point_stage?: unknown; items?: unknown[] } = {}): string {
  return JSON.stringify({
    safety_flag: fields.safety_flag ?? false,
    turning_point_stage: fields.turning_point_stage ?? "during",
    items: fields.items ?? [item()],
  });
}

// ---------------------------------------------------------------------------
// Reading results
// ---------------------------------------------------------------------------

export async function interviewRow(t: TestContext, interviewId: string) {
  const [row] = await t.ctx.db.select().from(interviews).where(eq(interviews.id, interviewId));
  if (!row) throw new Error("interview missing");
  return row;
}

export async function responseRow(t: TestContext, responseId: string) {
  const [row] = await t.ctx.db.select().from(responses).where(eq(responses.id, responseId));
  if (!row) throw new Error("response missing");
  return row;
}

export async function interviewItems(t: TestContext, interviewId: string) {
  return t.ctx.db.select().from(themeItems).where(eq(themeItems.interviewId, interviewId));
}

export async function safetyReportsFor(t: TestContext, requestId: string) {
  return t.ctx.db.select().from(safetyReports).where(eq(safetyReports.requestId, requestId));
}

/** Every log line recorded so far, as one string (scrubbed fields included). */
export function loggedText(t: TestContext): string {
  return JSON.stringify(t.logger.entries);
}
