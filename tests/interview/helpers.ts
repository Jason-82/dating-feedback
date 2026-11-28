import { eq } from "drizzle-orm";
import { interviews, jobs, safetyReports } from "@/server/db/schema";
import { readInterviewStateBlock, type InterviewerReply } from "@/server/interview/prompt";
import { LAST_TOPIC, nextTopic } from "@/server/interview/script";
import type { InterviewParticipants } from "@/server/interview/service";
import { decryptTranscript, type Transcript } from "@/server/interview/transcript";
import type { FakeHandler } from "@/server/llm/fake";
import type { LlmJsonRequest } from "@/server/llm/types";
import type { ResponderContext } from "@/lib/domain";
import type { TestContext } from "../helpers/context";
import { makeDate, makeRequest, makeUser } from "../helpers/fixtures";

/** A requester, a date and a live link, plus the participants the responder service would pass. */
export async function makeInterviewLink(t: TestContext, options: { context?: ResponderContext } = {}) {
  const context = options.context ?? "single_date";
  const user = await makeUser(t.ctx, { firstName: "Sam", pronoun: "he" });
  const date = await makeDate(t.ctx, user.id, {
    outcome: context === "ended_after_dates" ? "ended" : "no",
    dateOfDate: "2026-10-30",
  });
  const request = await makeRequest(t.ctx, date, {
    context,
    templateId: context === "ended_after_dates" ? "after_ended" : "after_no",
  });
  const p: InterviewParticipants = {
    requestId: request.id,
    userId: user.id,
    firstName: "Sam",
    pronoun: "he",
    dateOfDate: date.dateOfDate,
    context,
  };
  return { user, date, request, p };
}

/** A valid interviewer reply as the model would send it. */
export function replyJson(fields: Partial<InterviewerReply> = {}): string {
  const reply: InterviewerReply = {
    message: "Could you say a bit more about that?",
    topic: 1,
    is_probe: false,
    end: false,
    safety_flag: false,
    self_harm_flag: false,
    minor_flag: false,
    ...fields,
  };
  return JSON.stringify(reply);
}

export function stateOf(request: LlmJsonRequest) {
  const state = readInterviewStateBlock(request.messages.at(-1)?.content ?? "");
  if (!state) throw new Error("request has no interview_state block");
  return state;
}

/** A model that never follows up: always the next topic, then the end after topic 7. */
export const forwardModel: FakeHandler = (request) => {
  const { topic } = stateOf(request);
  const next = nextTopic(topic);
  return next === null
    ? replyJson({ message: "Thanks, that's everything.", topic: LAST_TOPIC, end: true })
    : replyJson({ message: `Model question for topic ${next}?`, topic: next });
};

/** A model that always asks a follow-up on the current topic, whatever the rules allow. */
export const followUpModel: FakeHandler = (request) => {
  const { topic } = stateOf(request);
  return replyJson({ message: `Model follow-up on topic ${topic}?`, topic, is_probe: true });
};

export async function interviewFor(t: TestContext, requestId: string) {
  const [row] = await t.ctx.db.select().from(interviews).where(eq(interviews.requestId, requestId));
  if (!row) throw new Error("no interview for this link");
  return row;
}

export function transcriptOf(t: TestContext, row: { id: string; transcriptEnc: string | null }): Transcript {
  const transcript = decryptTranscript(t.ctx.crypto, row.id, row.transcriptEnc);
  if (!transcript) throw new Error("transcript deleted");
  return transcript;
}

/*
 * Assertions are scoped to one interview or link: tests/helpers/context.ts reset() currently
 * truncates no tables (its LIKE pattern '\_\_%' cooks to '__%', which matches every name), so rows
 * from earlier tests in the same file are still there.
 */
export async function extractionJobsFor(t: TestContext, interviewId: string) {
  const rows = await t.ctx.db.select().from(jobs).where(eq(jobs.kind, "extract_interview"));
  return rows.filter((job) => (job.payload as { interviewId?: unknown }).interviewId === interviewId);
}

export async function safetyReportsFor(t: TestContext, requestId: string) {
  return t.ctx.db.select().from(safetyReports).where(eq(safetyReports.requestId, requestId));
}

/** Model calls made for interview turns so far. */
export function interviewCalls(t: TestContext): LlmJsonRequest[] {
  return t.llm.calls.filter((call) => call.purpose === "interview_turn");
}
