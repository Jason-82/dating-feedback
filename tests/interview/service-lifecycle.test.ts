import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { DAY_MS, MINUTE_MS } from "@/server/clock";
import { interviews, requests, responses, users } from "@/server/db/schema";
import {
  closeInterviewsForLink,
  endInterview,
  startInterview,
  submitAnswer,
  sweepStaleInterviews,
  type InterviewParticipants,
} from "@/server/interview/service";
import { claimResponseForSession } from "@/server/responses/lifecycle";
import { INTERVIEW_SAFETY_MESSAGE, interviewClosing } from "@/lib/copy";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeResponderSession } from "../helpers/fixtures";
import {
  safetyReportsFor,
  extractionJobsFor,
  forwardModel,
  interviewCalls,
  interviewFor,
  makeInterviewLink,
  replyJson,
  transcriptOf,
} from "./helpers";

const CLOSING = interviewClosing("Sam");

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

async function responseOf(responseId: string) {
  const [row] = await t.ctx.db.select().from(responses).where(eq(responses.id, responseId));
  return row!;
}

describe("handing the interview to extraction", () => {
  it("queues one extraction job with its dedupe key, and sets the transcript to expire in 14 days", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", forwardModel);
    await submitAnswer(t.ctx, p, "He picked a great taco place");
    await endInterview(t.ctx, p);
    await expect(endInterview(t.ctx, p)).rejects.toMatchObject({ code: "conflict" });

    const row = await interviewFor(t, p.requestId);
    expect(row.extractionStatus).toBe("queued");
    expect(row.transcriptPurgeAfter?.getTime()).toBe(row.endedAt!.getTime() + 14 * DAY_MS);
    const jobs = await extractionJobsFor(t, row.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ payload: { interviewId: row.id }, dedupeKey: `extract:${row.id}`, status: "queued" });
  });

  it("skips extraction for a chat with no answers and finishes the response at once", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    await endInterview(t.ctx, p);
    const row = await interviewFor(t, p.requestId);
    expect(row).toMatchObject({ turns: 0, extractionStatus: "skipped" });
    expect(await extractionJobsFor(t, row.id)).toHaveLength(0);
  });
});

describe("abandoned interviews", () => {
  it("ends interviews started more than 10 minutes ago, with no message, and leaves newer ones", async () => {
    const old = await makeInterviewLink(t);
    const quiet = await makeInterviewLink(t);
    await startInterview(t.ctx, old.p);
    await startInterview(t.ctx, quiet.p);
    t.llm.setHandler("interview_turn", forwardModel);
    await submitAnswer(t.ctx, old.p, "Good conversation about books");
    const before = transcriptOf(t, await interviewFor(t, old.p.requestId)).entries.length;

    t.clock.advance(5 * MINUTE_MS);
    const recent = await makeInterviewLink(t);
    await startInterview(t.ctx, recent.p);
    expect(await sweepStaleInterviews(t.ctx)).toBe(0);

    t.clock.advance(5 * MINUTE_MS + 1);
    expect(await sweepStaleInterviews(t.ctx)).toBe(2);
    expect(await sweepStaleInterviews(t.ctx)).toBe(0);

    const swept = await interviewFor(t, old.p.requestId);
    expect(swept).toMatchObject({ endReason: "abandoned", turns: 1, extractionStatus: "queued" });
    expect(transcriptOf(t, swept).entries).toHaveLength(before);
    expect(await interviewFor(t, quiet.p.requestId)).toMatchObject({ endReason: "abandoned", extractionStatus: "skipped" });
    expect(await interviewFor(t, recent.p.requestId)).toMatchObject({ endedAt: null });
    expect(await extractionJobsFor(t, swept.id)).toHaveLength(1);
    expect(await extractionJobsFor(t, (await interviewFor(t, quiet.p.requestId)).id)).toHaveLength(0);
  });
});

describe("a link that closes during the chat", () => {
  it.each([
    ["stopped", async (p: InterviewParticipants) => t.ctx.db.update(requests).set({ status: "stopped" }).where(eq(requests.id, p.requestId))],
    ["withdrawn", async (p: InterviewParticipants) => t.ctx.db.update(requests).set({ status: "withdrawn" }).where(eq(requests.id, p.requestId))],
    ["expired", async (p: InterviewParticipants) => t.ctx.db.update(requests).set({ expiresAt: t.clock.now() }).where(eq(requests.id, p.requestId))],
    ["owner suspended", async (p: InterviewParticipants) => t.ctx.db.update(users).set({ status: "suspended" }).where(eq(users.id, p.userId))],
  ])("ends with the closing when the link is %s, keeping what was said for extraction", async (_name, close) => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", forwardModel);
    await close(p);

    const result = await submitAnswer(t.ctx, p, "The goodbye was sweet");
    expect(result).toEqual({ messages: [{ role: "interviewer", text: CLOSING }], ended: true, endKind: "closing" });
    expect(interviewCalls(t)).toHaveLength(0);
    const row = await interviewFor(t, p.requestId);
    expect(row).toMatchObject({ endReason: "closed", turns: 1, extractionStatus: "queued" });
    expect(transcriptOf(t, row).entries.filter((e) => e.kind === "answer").map((e) => e.text)).toEqual(["The goodbye was sweet"]);
  });

  it("still screens an answer that arrives after the link closed", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    await t.ctx.db.update(requests).set({ status: "stopped" }).where(eq(requests.id, p.requestId));
    expect(await submitAnswer(t.ctx, p, "He followed me home and would not leave")).toMatchObject({ endKind: "safety" });
    expect(await safetyReportsFor(t, p.requestId)).toHaveLength(1);
  });

  it("ends every open chat on a link at once when it is stopped", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", forwardModel);
    await submitAnswer(t.ctx, p, "Fun bowling");
    expect(await closeInterviewsForLink(t.ctx, p.requestId)).toBe(1);
    expect(await closeInterviewsForLink(t.ctx, p.requestId)).toBe(0);
    expect(await interviewFor(t, p.requestId)).toMatchObject({ endReason: "closed", extractionStatus: "queued" });
    await expect(submitAnswer(t.ctx, p, "more")).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("a second device on the same link (shadow response)", () => {
  async function twoDevices() {
    const link = await makeInterviewLink(t);
    const first = await makeResponderSession(t.ctx, link.request.id);
    const second = await makeResponderSession(t.ctx, link.request.id);
    const pooled = await claimResponseForSession(t.ctx, link.request, first.id);
    const shadow = await claimResponseForSession(t.ctx, link.request, second.id);
    expect(shadow.response.isShadow).toBe(true);
    return { ...link, pooled: pooled.response, shadow: shadow.response };
  }

  it("runs the chat the same way, but never extracts it and deletes its transcript when it ends", async () => {
    const { p, shadow } = await twoDevices();
    const device: InterviewParticipants = { ...p, responseId: shadow.id };
    t.llm.setHandler("interview_turn", forwardModel);

    const start = await startInterview(t.ctx, device);
    expect(start.messages).toHaveLength(2);
    expect(await submitAnswer(t.ctx, device, "Great playlist in his car")).toMatchObject({ messages: [{ text: "Model question for topic 2?" }] });
    expect(await endInterview(t.ctx, device)).toEqual({ messages: [{ role: "interviewer", text: CLOSING }], ended: true, endKind: "closing" });

    const [row] = await t.ctx.db.select().from(interviews).where(eq(interviews.responseId, shadow.id));
    expect(row).toMatchObject({ turns: 1, endReason: "responder_done", extractionStatus: "skipped", transcriptEnc: null });
    expect(row?.transcriptDeletedAt).toEqual(t.clock.now());
    expect(await extractionJobsFor(t, row!.id)).toHaveLength(0);
    expect((await responseOf(shadow.id)).completedAt).toBeNull();
  });

  it("files a safety report from a second device and keeps the link's pooled response out of reports", async () => {
    const { p, shadow, pooled } = await twoDevices();
    const device: InterviewParticipants = { ...p, responseId: shadow.id };
    await startInterview(t.ctx, device);
    expect(await submitAnswer(t.ctx, device, "He slapped me when I tried to leave")).toMatchObject({ endKind: "safety" });

    expect(await safetyReportsFor(t, p.requestId)).toHaveLength(1);
    expect(await responseOf(shadow.id)).toMatchObject({ excludedReason: "safety" });
    expect(await responseOf(pooled.id)).toMatchObject({ excludedReason: "safety", safetyFlag: true });
  });

  it("refuses a response id from another link", async () => {
    const { shadow } = await twoDevices();
    const other = await makeInterviewLink(t);
    await expect(startInterview(t.ctx, { ...other.p, responseId: shadow.id })).rejects.toMatchObject({ code: "not_found" });
  });

  it("runs the usual chat on a response already kept out of reports, without extracting or keeping it", async () => {
    const { p, pooled } = await twoDevices();
    await t.ctx.db.update(responses).set({ excludedReason: "safety", safetyFlag: true }).where(eq(responses.id, pooled.id));
    const device: InterviewParticipants = { ...p, responseId: pooled.id };
    t.llm.setHandler("interview_turn", forwardModel);

    expect((await startInterview(t.ctx, device)).messages).toHaveLength(2);
    expect(await submitAnswer(t.ctx, device, "He was a good listener")).toMatchObject({ messages: [{ text: "Model question for topic 2?" }] });
    expect(await submitAnswer(t.ctx, device, "done")).toMatchObject({ ended: true, endKind: "closing" });
    const [row] = await t.ctx.db.select().from(interviews).where(eq(interviews.responseId, pooled.id));
    expect(row).toMatchObject({ extractionStatus: "skipped", transcriptEnc: null });
    expect(await extractionJobsFor(t, row!.id)).toHaveLength(0);
  });

  it("refuses a chat for a response that ended because the responder is under 18", async () => {
    const { p, pooled } = await twoDevices();
    await t.ctx.db.update(responses).set({ excludedReason: "minor", minorFlag: true }).where(eq(responses.id, pooled.id));
    await expect(startInterview(t.ctx, { ...p, responseId: pooled.id })).rejects.toMatchObject({ code: "conflict" });
  });

  it.todo(
    "gives a second device its own interview while the first device's is open (needs interviews_request_unique dropped: the spec allows one interview per response)",
  );
});

describe("changes while the model is writing", () => {
  it("still applies a model safety flag when End was tapped during the call", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", async () => {
      await endInterview(t.ctx, p);
      return replyJson({ safety_flag: true });
    });

    const result = await submitAnswer(t.ctx, p, "Something about the end of the night worried me");
    expect(result).toEqual({ messages: [{ role: "interviewer", text: INTERVIEW_SAFETY_MESSAGE }], ended: true, endKind: "safety" });
    const row = await interviewFor(t, p.requestId);
    expect(row).toMatchObject({ endReason: "responder_done", safetyFlag: true, extractionStatus: "skipped" });
    expect(await responseOf(row.responseId)).toMatchObject({ excludedReason: "safety" });
    const [report] = await safetyReportsFor(t, p.requestId);
    expect(report?.source).toBe("interviewer_flag");
  });

  it("reports the chat as ended, with the answer kept, when the sweep ended it during the call", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    t.llm.setHandler("interview_turn", async () => {
      t.clock.advance(11 * MINUTE_MS);
      await sweepStaleInterviews(t.ctx);
      return replyJson({ topic: 2, message: "Late question?" });
    });

    expect(await submitAnswer(t.ctx, p, "The museum was a fun pick")).toEqual({ messages: [], ended: true, endKind: "closing" });
    const row = await interviewFor(t, p.requestId);
    expect(row).toMatchObject({ endReason: "abandoned", turns: 1, extractionStatus: "queued" });
    expect(transcriptOf(t, row).entries.at(-1)).toMatchObject({ role: "responder", text: "The museum was a fun pick" });
  });

  it("lets the later of two answers sent at once win, keeping both", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    let second: Promise<unknown> | undefined;
    let calls = 0;
    t.llm.setHandler("interview_turn", async () => {
      const call = ++calls;
      if (call === 1) {
        second = submitAnswer(t.ctx, p, "Second answer");
        await second;
      }
      return replyJson({ topic: 2, message: `Question from call ${call}?` });
    });

    await expect(submitAnswer(t.ctx, p, "First answer")).rejects.toMatchObject({ code: "conflict" });
    await expect(second).resolves.toMatchObject({ messages: [{ text: "Question from call 2?" }], ended: false });
    const row = await interviewFor(t, p.requestId);
    expect(row.turns).toBe(2);
    expect(transcriptOf(t, row).entries.slice(-3).map((e) => e.text)).toEqual(["First answer", "Second answer", "Question from call 2?"]);
  });
});
