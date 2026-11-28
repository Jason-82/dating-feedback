import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { judgeReply, readState } from "@/server/interview/engine";
import { fakeInterviewerHandler } from "@/server/interview/fake-interviewer";
import { parseInterviewerReply } from "@/server/interview/prompt";
import { startInterview, submitAnswer } from "@/server/interview/service";
import { createFakeLlm } from "@/server/llm/fake";
import { createTestContext, type TestContext } from "../helpers/context";
import { interviewCalls, interviewFor, makeInterviewLink } from "./helpers";

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
});
beforeEach(async () => {
  await t.reset();
  t.llm.setHandler("interview_turn", fakeInterviewerHandler);
});
afterAll(async () => {
  await t.close();
});

describe("scripted fake interviewer", () => {
  it("is registered as the default for local development", async () => {
    const llm = createFakeLlm();
    const { p } = await makeInterviewLink(t);
    await startInterview({ ...t.ctx, llm }, p);
    const result = await submitAnswer({ ...t.ctx, llm }, p, "The tapas place was perfect for talking");
    expect(result.messages[0]?.text).toContain("Was there a moment your interest changed");
  });

  it("follows up once on a vague answer, moves through the script and ends after topic 7", async () => {
    const { p } = await makeInterviewLink(t);
    await startInterview(t.ctx, p);
    const answers = [
      "no chemistry", // vague: follow-up on topic 1
      "He was really curious about my job and asked good questions",
      "Later in the date, when the bill came", // topic 2 answered specifically
      "He made a big deal about splitting it exactly", // topic 3
      "Something he could do differently for sure", // topic 4
      "Kind of nervous", // vague: follow-up on topic 5
      "He kept checking his phone while I was talking",
      "Put the phone away and just be there", // topic 6
      "Asking questions, he was a good listener early on", // topic 7
    ];
    const asked: string[] = [];
    let ended = false;
    for (const answer of answers) {
      const result = await submitAnswer(t.ctx, p, answer);
      asked.push(...result.messages.map((m) => m.text));
      ended = result.ended;
    }
    expect(asked).toEqual([
      "What made that good?",
      "Was there a moment your interest changed: before you met, early on, later in the date, the goodbye, or the texting after?",
      "What did that look like?",
      "Is that more about fit, who Sam is, or something he could do differently?",
      "Anything about how Sam came across: conversation, energy, confidence, style?",
      "Can you give an example?",
      "If Sam could change one thing on future dates, what would matter most?",
      "Anything he should keep doing?",
      "Thanks, that's really helpful. Sam will only ever see themes pooled with other people's answers.",
    ]);
    expect(ended).toBe(true);
    const row = await interviewFor(t, p.requestId);
    expect(row).toMatchObject({ endReason: "completed", turns: 9 });
    expect(readState(row.state)).toMatchObject({ modelFailures: 0, followUpsTotal: 2 });
  });

  it("only produces replies that pass the server's validation", async () => {
    const { p } = await makeInterviewLink(t, { context: "ended_after_dates" });
    await startInterview(t.ctx, p);
    await submitAnswer(t.ctx, p, "The second dinner at his place was lovely");
    for (const request of interviewCalls(t)) {
      const reply = await fakeInterviewerHandler(request, 0);
      expect(typeof reply).toBe("string");
      expect(judgeReply(parseInterviewerReply(reply as string)).kind).not.toBe("invalid");
    }
    expect((await interviewFor(t, p.requestId)).turns).toBe(1);
  });

  it("uses the It-ended wording for a link made for an ending", async () => {
    const { p } = await makeInterviewLink(t, { context: "ended_after_dates" });
    await startInterview(t.ctx, p);
    const result = await submitAnswer(t.ctx, p, "The second dinner at his place was lovely");
    expect(result.messages[0]?.text).toBe("Was there a point where things changed for you?");
  });

  it("fails like a provider error on a request it can't read", async () => {
    const result = await fakeInterviewerHandler(
      { purpose: "interview_turn", model: "m", system: "", messages: [{ role: "user", content: "" }], jsonSchema: {}, maxTokens: 1, effort: "low", timeoutMs: 1 },
      0,
    );
    expect(result).toMatchObject({ ok: false, reason: "provider_error" });
  });
});
