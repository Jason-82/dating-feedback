import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { interviews, safetyReports } from "@/server/db/schema";
import {
  INTERVIEW_SAFETY_MESSAGE,
  INTERVIEW_SELF_HARM_MESSAGE,
  interviewClosing,
  interviewOpening,
  UNDER_18_MESSAGE,
} from "@/lib/copy";
import { INTERVIEW_LIMITS } from "@/lib/domain";
import { createTestContext, type TestContext } from "../../helpers/context";
import { useContextForRoutes } from "../../helpers/http";
import { Device, makeLink, replyJson, resetAll, type TestLink } from "./support";

const TOPIC_1 = "What was the best part of the date?";
const CLOSING = interviewClosing("Alex");

describe("the interview routes", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
    useContextForRoutes(t.ctx);
  });
  beforeEach(async () => {
    await resetAll(t);
    t.llm.setHandler("interview_turn", undefined);
  });
  afterAll(async () => {
    await t.close();
  });

  async function chatting(link?: TestLink): Promise<{ link: TestLink; device: Device }> {
    const target = link ?? (await makeLink(t));
    const device = new Device(target.token);
    await device.consent();
    const start = await device.call("interview");
    expect(start.status).toBe(200);
    return { link: target, device };
  }

  async function safetyReportsOn(requestId: string) {
    return t.ctx.db.select().from(safetyReports).where(eq(safetyReports.requestId, requestId));
  }

  it("starts with the fixed opening and the first question, and resumes after a reload", async () => {
    const link = await makeLink(t);
    const device = new Device(link.token);
    await device.consent();
    const start = await device.call("interview");
    expect(start.status).toBe(200);
    expect(start.json).toEqual({
      messages: [
        { role: "interviewer", text: interviewOpening("Alex", "single_date") },
        { role: "interviewer", text: TOPIC_1 },
      ],
      ended: false,
      endKind: null,
    });
    expect((await device.state()).json.session).toEqual({
      quickSubmitted: false,
      interview: "active",
      messages: start.json.messages,
    });
  });

  it("uses the ending's wording for a link made for an ending", async () => {
    const { device } = await chatting(await makeLink(t, { context: "ended_after_dates" }));
    const messages = (await device.state()).json.session.messages;
    expect(messages[0].text).toBe(interviewOpening("Alex", "ended_after_dates"));
    expect(messages[1].text).toBe("What was the best part of your time together?");
  });

  it("sends an answer through the model and returns the next question", async () => {
    const { device } = await chatting();
    t.llm.setHandler("interview_turn", () => replyJson({ message: "Was there a moment your interest changed?", topic: 2 }));
    const res = await device.call("message", { text: "The walk by the river was lovely." });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      messages: [{ role: "interviewer", text: "Was there a moment your interest changed?" }],
      ended: false,
      endKind: null,
    });
    const resumed = (await device.state()).json.session.messages;
    expect(resumed.slice(-2)).toEqual([
      { role: "responder", text: "The walk by the river was lovely." },
      { role: "interviewer", text: "Was there a moment your interest changed?" },
    ]);
  });

  it("ends with the closing when the responder types done or taps End", async () => {
    const typed = await chatting();
    const done = await typed.device.call("message", { text: "Done." });
    expect(done.json).toEqual({ messages: [{ role: "interviewer", text: CLOSING }], ended: true, endKind: "closing" });
    expect((await typed.device.state()).json.session).toEqual({ quickSubmitted: false, interview: "ended" });

    const tapped = await chatting();
    const end = await tapped.device.call("end");
    expect(end.status).toBe(200);
    expect(end.json).toEqual({ messages: [{ role: "interviewer", text: CLOSING }], ended: true, endKind: "closing" });
    const [row] = await t.ctx.db.select().from(interviews).where(eq(interviews.requestId, tapped.link.requestId));
    expect(row).toMatchObject({ endReason: "responder_done" });
  });

  it("ends on a safety disclosure caught by the keyword screen, with endKind safety and a report for moderation", async () => {
    const { link, device } = await chatting();
    const res = await device.call("message", { text: "He wouldn't let me leave his car" });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ messages: [{ role: "interviewer", text: INTERVIEW_SAFETY_MESSAGE }], ended: true, endKind: "safety" });
    expect(t.llm.calls.filter((call) => call.purpose === "interview_turn")).toHaveLength(0);
    const reports = await safetyReportsOn(link.requestId);
    expect(reports.map((report) => report.source)).toEqual(["keyword_screen"]);
    // The link and the requester's view don't change.
    expect((await new Device(link.token).state()).json).toMatchObject({ state: "live", session: null });
  });

  it("ends through the matching fixed path when the model flags safety, self-harm or a minor", async () => {
    const cases = [
      { flag: { safety_flag: true }, endKind: "safety", text: INTERVIEW_SAFETY_MESSAGE },
      { flag: { self_harm_flag: true }, endKind: "self_harm", text: INTERVIEW_SELF_HARM_MESSAGE },
      { flag: { minor_flag: true }, endKind: "minor", text: UNDER_18_MESSAGE },
    ];
    for (const { flag, endKind, text } of cases) {
      const { device } = await chatting();
      t.llm.setHandler("interview_turn", () => replyJson({ message: "Generated text the page must not show.", ...flag }));
      const res = await device.call("message", { text: "It was a lot." });
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ messages: [{ role: "interviewer", text }], ended: true, endKind });
      expect((await device.state()).json.session.interview).toBe("ended");
    }
  });

  it("refuses answers before the chat starts, after it ends, and over the length limit", async () => {
    const link = await makeLink(t);
    const device = new Device(link.token);
    await device.consent();
    expect((await device.call("message", { text: "Hello" })).status).toBe(409);
    expect((await device.call("end")).status).toBe(409);

    expect((await device.call("interview")).status).toBe(200);
    const twice = await device.call("interview");
    expect(twice.status).toBe(409);
    expect(twice.json.error.message).toBe("You've already started the chat.");

    expect((await device.call("message", { text: "x".repeat(INTERVIEW_LIMITS.maxAnswerChars + 1) })).status).toBe(400);
    expect((await device.call("message", { text: "   " })).status).toBe(400);
    expect((await device.call("message", {})).status).toBe(400);

    await device.call("end");
    expect((await device.call("message", { text: "One more thing" })).status).toBe(409);
    expect((await device.call("end")).status).toBe(409);
  });

  it("refuses a device that hasn't confirmed 18+, and keeps two devices' chats apart", async () => {
    const link = await makeLink(t);
    const stranger = new Device(link.token);
    expect((await stranger.call("interview")).status).toBe(401);
    expect((await stranger.call("message", { text: "Hi" })).status).toBe(401);

    const { device: first } = await chatting(link);
    const { device: second } = await chatting(link);
    t.llm.setHandler("interview_turn", () => replyJson({ message: "Next question?", topic: 2 }));
    await first.call("message", { text: "First device's answer." });
    const secondMessages = (await second.state()).json.session.messages;
    expect(secondMessages).toHaveLength(2);
    expect(JSON.stringify(secondMessages)).not.toContain("First device's answer.");
  });

  it("ends an open chat when its link closes, and answers later calls with the link's status", async () => {
    const { link, device } = await chatting();
    const other = new Device(link.token);
    expect((await other.call("close", { reason: "stop" })).status).toBe(200);
    const res = await device.call("message", { text: "Still here?" });
    expect(res.status).toBe(410);
    expect(res.json.error).toMatchObject({ code: "gone", state: "closed" });
    const [row] = await t.ctx.db.select().from(interviews).where(eq(interviews.requestId, link.requestId));
    expect(row).toMatchObject({ endReason: "closed" });
    expect((await device.state()).json).toEqual({ state: "closed" });
  });
});
