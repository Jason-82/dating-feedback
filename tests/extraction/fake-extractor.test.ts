import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@/server/config";
import { runExtraction } from "@/server/extraction/extract";
import { fakeExtractionReply } from "@/server/extraction/fake-extractor";
import { buildExtractionRequest } from "@/server/extraction/prompt";
import { cleanExtractionItems, parseExtractionReply } from "@/server/extraction/schema";
import type { TranscriptEntry } from "@/server/interview/transcript";
import { createFakeLlm } from "@/server/llm/fake";
import type { ResponderContext } from "@/lib/domain";
import { createTestContext, type TestContext } from "../helpers/context";
import { ANSWERS, answerEntry, interviewItems, interviewerEntry, makeEndedInterview, sampleEntries } from "./helpers";

const at = new Date("2026-11-02T14:50:00.000Z");
const config = loadConfig({ APP_ENV: "test" });

function requestFor(answers: string[], context: ResponderContext = "single_date") {
  const entries: TranscriptEntry[] = answers.flatMap((answer) => [interviewerEntry("Tell me more?", "question", at, 1), answerEntry(answer, at)]);
  return buildExtractionRequest(config, { context, entries });
}

function parsed(text: string) {
  const result = parseExtractionReply(text);
  if (!result.ok) throw new Error(`fake reply failed validation: ${result.problem}`);
  return result.reply;
}

describe("fake extractor", () => {
  it("writes replies that pass validation with nothing dropped", () => {
    const reply = parsed(fakeExtractionReply(buildExtractionRequest(config, { context: "single_date", entries: sampleEntries(at) })));
    const cleaned = cleanExtractionItems(reply.items, { requesterFirstName: "Alex" });
    expect(cleaned.dropped).toBe(0);
    expect(cleaned.items.length).toBeGreaterThan(0);
    expect(reply.safety_flag).toBe(false);
  });

  it("maps phrases to codes with a fixed paraphrase, confidence 0.8 and a stage from the answer", () => {
    const reply = parsed(fakeExtractionReply(requestFor([ANSWERS.best, ANSWERS.turn, "They texted too much afterwards and showed up late"])));
    const byCode = new Map(reply.items.map((i) => [i.code, i]));
    expect([...byCode.keys()].sort()).toEqual(
      ["conversation.work_talk", "followup.too_much", "planning.late", "positive.easy_to_talk_to"].sort(),
    );
    expect(byCode.get("positive.easy_to_talk_to")).toMatchObject({ polarity: "positive", kind: "fixable", stage: "first_impression", paraphrase: "Easy to talk to" });
    expect(byCode.get("conversation.work_talk")).toMatchObject({ polarity: "negative", stage: "during", paraphrase: "Talked about work a lot" });
    expect(byCode.get("followup.too_much")).toMatchObject({ stage: "after" });
    expect(reply.items.every((i) => i.confidence === 0.8)).toBe(true);
    expect(reply.turning_point_stage).toBe("first_impression");
  });

  it("gives long answers specificity 2 and short ones 1", () => {
    const long = parsed(fakeExtractionReply(requestFor([ANSWERS.detail])));
    expect(long.items.find((i) => i.code === "conversation.work_talk")?.specificity).toBe(2);
    const short = parsed(fakeExtractionReply(requestFor(["no spark really"])));
    expect(short.items).toEqual([expect.objectContaining({ code: "other.no_spark", kind: "no_spark", specificity: 1 })]);
  });

  it("flags safety phrases with no items, and leaves the turning point unspecified for an ending", () => {
    expect(parsed(fakeExtractionReply(requestFor(["I felt unsafe when he followed me to my car"])))).toEqual({
      safety_flag: true,
      turning_point_stage: "unspecified",
      items: [],
    });
    expect(parsed(fakeExtractionReply(requestFor([ANSWERS.turn], "ended_after_dates"))).turning_point_stage).toBe("unspecified");
  });

  it("reads only responder answers, never the interviewer's words", () => {
    const entries: TranscriptEntry[] = [interviewerEntry("Was the phone a problem, or work?", "question", at, 5), answerEntry("Not really", at)];
    expect(parsed(fakeExtractionReply(buildExtractionRequest(config, { context: "single_date", entries }))).items).toEqual([]);
  });

  it("is the default extraction handler once imported", async () => {
    const llm = createFakeLlm();
    const result = await llm.completeJson(requestFor([ANSWERS.turn]));
    expect(result.ok).toBe(true);
  });
});

describe("fake extractor through the worker", () => {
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

  it("codes an interview end to end with no handler set", async () => {
    const fx = await makeEndedInterview(t);
    expect(await runExtraction(t.ctx, fx.interviewId)).toBe("done");
    const codes = (await interviewItems(t, fx.interviewId)).map((i) => i.code).sort();
    expect(codes).toEqual(["conversation.work_talk", "positive.easy_to_talk_to"]);
  });
});
