import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ReportContent } from "@/lib/contracts";
import { buildReportContent, type PoolResponse } from "@/server/reports/pooling";
import { interviewItem, poolResponse, quickItem } from "./support";

/** Pure pooling rules: no database, just responses in and report content out. */

const PERIOD = "2026-12";

function build(responses: PoolResponse[]) {
  return buildReportContent({ period: PERIOD, responses });
}

function mustBuild(responses: PoolResponse[]): ReportContent {
  const content = build(responses);
  if (!content) throw new Error("expected a report");
  // Whatever the builder makes must satisfy the requester-facing contract.
  expect(ReportContent.parse(content)).toEqual(content);
  return content;
}

function allLines(content: ReportContent) {
  return [...content.sections.works, ...content.sections.workOn, ...content.sections.fit, ...content.sections.other];
}

function lineFor(content: ReportContent, code: string, polarity: "positive" | "negative" = "negative") {
  return allLines(content).find((line) => line.code === code && line.polarity === polarity);
}

const easy = () => quickItem("positive.easy_to_talk_to", "positive");

describe("buildReportContent: who counts", () => {
  it("needs at least 3 responders from at least 3 different links", () => {
    expect(build([poolResponse([easy()]), poolResponse([easy()])])).toBeNull();
    expect(mustBuild([poolResponse([easy()]), poolResponse([easy()]), poolResponse([easy()])]).nResponses).toBe(3);
    // Three responders but only two links can't happen with one pooled response per link; still refused.
    expect(
      build([poolResponse([easy()], { requestId: "a" }), poolResponse([easy()], { requestId: "a" }), poolResponse([easy()], { requestId: "b" })]),
    ).toBeNull();
  });

  it("counts grouped responses as one responder everywhere", () => {
    const shared = poolResponse([quickItem("conversation.phone")], { identity: "group-1" });
    const sameBrowser = poolResponse([quickItem("conversation.phone"), easy()], { identity: "group-1" });
    const content = mustBuild([shared, sameBrowser, poolResponse([easy()]), poolResponse([easy(), quickItem("conversation.phone")])]);

    expect(content.nResponses).toBe(3);
    // The group raised the phone code twice but is one responder: with one other responder, 2 of 3.
    expect(lineFor(content, "conversation.phone")).toMatchObject({ count: 2, of: 3 });
    expect(lineFor(content, "positive.easy_to_talk_to", "positive")).toMatchObject({ count: 3, of: 3 });

    // Three responses where two share a group are only 2 responders: no report.
    expect(
      build([poolResponse([easy()], { identity: "g" }), poolResponse([easy()], { identity: "g" }), poolResponse([easy()])]),
    ).toBeNull();
  });

  it("a code only the two grouped responses raised stays hidden", () => {
    const content = mustBuild([
      poolResponse([quickItem("planning.late"), easy()], { identity: "g" }),
      poolResponse([quickItem("planning.late"), easy()], { identity: "g" }),
      poolResponse([easy()]),
      poolResponse([easy()]),
    ]);
    expect(lineFor(content, "planning.late")).toBeUndefined();
    expect(content.notShown).toEqual({ total: 1, fixable: 1, fit: 0 });
  });

  it("ignores responses without theme items, including their turning point", () => {
    expect(build([poolResponse([easy()]), poolResponse([easy()]), poolResponse([], { turningPointStage: "during" })])).toBeNull();

    const content = mustBuild([
      poolResponse([easy()], { turningPointStage: "during" }),
      poolResponse([easy()]),
      poolResponse([easy()]),
      poolResponse([], { turningPointStage: "during" }),
    ]);
    expect(content.nResponses).toBe(3);
    expect(content.interestChanged).toEqual([]);
  });
});

describe("buildReportContent: which codes show", () => {
  it("shows a code only when 2 or more responders raised it, as count of N", () => {
    const content = mustBuild([
      poolResponse([easy(), quickItem("followup.slow")]),
      poolResponse([easy(), quickItem("followup.slow")]),
      poolResponse([easy(), quickItem("planning.late")]),
      poolResponse([quickItem("fit.distance")]),
    ]);
    expect(lineFor(content, "positive.easy_to_talk_to", "positive")).toMatchObject({ line: "Easy to talk to", count: 3, of: 4 });
    expect(lineFor(content, "followup.slow")).toMatchObject({ line: "Slow to follow up", count: 2, of: 4 });
    expect(lineFor(content, "planning.late")).toBeUndefined();
    expect(lineFor(content, "fit.distance")).toBeUndefined();
    expect(content.notShown).toEqual({ total: 2, fixable: 1, fit: 1 });
  });

  it("counts a code once per responder however many times they raised it", () => {
    const content = mustBuild([
      poolResponse([quickItem("conversation.work_talk"), interviewItem("conversation.work_talk", "negative", { stage: "during" })]),
      poolResponse([easy()]),
      poolResponse([easy()]),
    ]);
    expect(lineFor(content, "conversation.work_talk")).toBeUndefined();
    expect(content.notShown).toEqual({ total: 1, fixable: 1, fit: 0 });
  });

  it("never shows other.* labels, even when several responders raise them", () => {
    const label = "other.talked_about_their_ex";
    const content = mustBuild([
      poolResponse([interviewItem(label, "negative", { kind: "fixable" }), easy()]),
      poolResponse([interviewItem(label, "negative", { kind: "fit" }), easy()]),
      poolResponse([interviewItem(label, "negative", { kind: "fixable" })]),
    ]);
    expect(allLines(content).map((line) => line.code)).toEqual(["positive.easy_to_talk_to"]);
    expect(JSON.stringify(content)).not.toContain("talked_about_their_ex");
    // Each responder behind a code that can't be shown is one hidden comment.
    expect(content.notShown).toEqual({ total: 3, fixable: 2, fit: 1 });
  });

  it("never shows a code on a side the taxonomy doesn't use", () => {
    const content = mustBuild([
      poolResponse([quickItem("positive.fun", "negative"), quickItem("conversation.work_talk", "positive")]),
      poolResponse([quickItem("positive.fun", "negative"), quickItem("conversation.work_talk", "positive")]),
      poolResponse([easy()]),
    ]);
    expect(allLines(content)).toEqual([]);
    expect(content.notShown).toEqual({ total: 5, fixable: 5, fit: 0 });
  });

  it("counts opposite polarities separately, once on each side", () => {
    const content = mustBuild([
      // One responder said the humor both worked and didn't (quick tap and interview): once on each side.
      poolResponse([quickItem("conversation.humor", "positive"), interviewItem("conversation.humor", "negative")]),
      poolResponse([quickItem("conversation.humor", "positive")]),
      poolResponse([quickItem("conversation.humor", "negative")]),
    ]);
    expect(lineFor(content, "conversation.humor", "positive")).toMatchObject({ line: "Funny", count: 2, of: 3 });
    expect(lineFor(content, "conversation.humor", "negative")).toMatchObject({ line: "Humor didn't land", count: 2, of: 3 });
    expect(content.sections.works.map((line) => line.line)).toEqual(["Funny"]);
    expect(content.sections.workOn.map((line) => line.line)).toEqual(["Humor didn't land"]);
  });

  it("never includes ids or anything about a single response", () => {
    const pool = [
      poolResponse([easy()], { responseId: randomUUID(), requestId: randomUUID(), identity: randomUUID(), turningPointStage: "during" }),
      poolResponse([easy()], { responseId: randomUUID(), requestId: randomUUID(), turningPointStage: "during" }),
      poolResponse([quickItem("planning.late")], { responseId: randomUUID(), requestId: randomUUID() }),
    ];
    const content = mustBuild(pool);
    const json = JSON.stringify(content);
    for (const response of pool) {
      expect(json).not.toContain(response.responseId);
      expect(json).not.toContain(response.requestId);
      expect(json).not.toContain(response.identity);
    }
    expect(Object.keys(content).sort()).toEqual(["interestChanged", "nResponses", "notShown", "period", "sections", "version"]);
  });
});

describe("buildReportContent: stage of a line", () => {
  it("shows a stage only when 2+ responders gave it and no other stage ties it", () => {
    const during = (code: string) => interviewItem(code, "negative", { stage: "during" });
    const after = (code: string) => interviewItem(code, "negative", { stage: "after" });
    const content = mustBuild([
      poolResponse([during("conversation.work_talk"), during("followup.slow"), during("planning.late")]),
      poolResponse([during("conversation.work_talk"), during("followup.slow"), after("planning.late")]),
      poolResponse([after("conversation.work_talk"), after("followup.slow")]),
      poolResponse([after("followup.slow")]),
    ]);
    expect(lineFor(content, "conversation.work_talk")).toMatchObject({ stage: "during", stageLabel: "during the date", count: 3 });
    // 2 during and 2 after: a tie shows no stage.
    expect(lineFor(content, "followup.slow")).toMatchObject({ stage: null, stageLabel: null, count: 4 });
    // 1 during and 1 after: neither reaches 2.
    expect(lineFor(content, "planning.late")).toMatchObject({ stage: null, stageLabel: null, count: 2 });
  });

  it("prefers a responder's interview item over their quick tap", () => {
    const content = mustBuild([
      poolResponse([quickItem("followup.slow"), interviewItem("followup.slow", "negative", { stage: "after" })]),
      poolResponse([interviewItem("followup.slow", "negative", { stage: "after" })]),
      poolResponse([easy()]),
    ]);
    expect(lineFor(content, "followup.slow")).toMatchObject({ stage: "after", stageLabel: "texting after", count: 2 });
  });

  it("a responder whose own items disagree on the stage contributes none", () => {
    const content = mustBuild([
      poolResponse([
        interviewItem("conversation.work_talk", "negative", { stage: "during" }),
        interviewItem("conversation.work_talk", "negative", { stage: "goodbye" }),
      ]),
      poolResponse([interviewItem("conversation.work_talk", "negative", { stage: "during" })]),
      poolResponse([easy()]),
    ]);
    expect(lineFor(content, "conversation.work_talk")).toMatchObject({ stage: null, count: 2 });
  });
});

describe("buildReportContent: kind and sections", () => {
  it("uses the kind most responders gave, else the code's own kind", () => {
    const asFit = interviewItem("conversation.work_talk", "negative", { kind: "fit" });
    const fitByMajority = mustBuild([
      poolResponse([asFit]),
      poolResponse([asFit]),
      poolResponse([interviewItem("conversation.work_talk", "negative", { kind: "fixable" })]),
    ]);
    expect(lineFor(fitByMajority, "conversation.work_talk")).toMatchObject({ kind: "fit" });
    expect(fitByMajority.sections.fit.map((line) => line.code)).toEqual(["conversation.work_talk"]);

    const tied = mustBuild([
      poolResponse([asFit]),
      poolResponse([interviewItem("conversation.work_talk", "negative", { kind: "external" })]),
      poolResponse([easy()]),
    ]);
    expect(lineFor(tied, "conversation.work_talk")).toMatchObject({ kind: "fixable" });
    expect(tied.sections.workOn.map((line) => line.code)).toEqual(["conversation.work_talk"]);
  });

  it("reads a responder's kind from their interview item when they also tapped it", () => {
    const content = mustBuild([
      poolResponse([quickItem("energy.level"), interviewItem("energy.level", "negative", { kind: "fit" })]),
      poolResponse([interviewItem("energy.level", "negative", { kind: "fit" })]),
      poolResponse([easy()]),
    ]);
    expect(lineFor(content, "energy.level")).toMatchObject({ kind: "fit", count: 2 });
  });

  it("sorts lines into sections: positives, fixable, fit, then no spark and own situation", () => {
    const twice = (...items: ReturnType<typeof quickItem>[]) => [poolResponse(items), poolResponse(items)];
    const content = mustBuild([
      ...twice(
        quickItem("positive.fun", "positive"),
        quickItem("fit.interests", "positive"),
        quickItem("planning.late"),
        quickItem("fit.values"),
        quickItem("other.no_spark"),
        quickItem("other.external"),
      ),
      poolResponse([easy()]),
    ]);
    expect(content.sections.works.map((line) => line.line)).toEqual(["Fun to be with", "Lots in common"]);
    expect(content.sections.workOn.map((line) => line.line)).toEqual(["Arrived late"]);
    expect(content.sections.fit.map((line) => line.line)).toEqual(["Different values"]);
    expect(content.sections.other.map((line) => line.line)).toEqual([
      "No spark, no specific reason",
      "Their own situation (timing, not ready, someone else)",
    ]);
    expect(content.sections.fit[0]).toMatchObject({ kind: "fit", polarity: "negative" });
    expect(content.sections.other.map((line) => line.kind)).toEqual(["no_spark", "external"]);
  });

  it("orders each section by count, then by line text", () => {
    const content = mustBuild([
      poolResponse([quickItem("planning.late"), quickItem("followup.slow"), quickItem("conversation.phone")]),
      poolResponse([quickItem("planning.late"), quickItem("followup.slow"), quickItem("conversation.phone")]),
      poolResponse([quickItem("planning.late")]),
    ]);
    expect(content.sections.workOn.map((line) => [line.line, line.count])).toEqual([
      ["Arrived late", 3],
      ["On the phone during the date", 2],
      ["Slow to follow up", 2],
    ]);
  });
});

describe("buildReportContent: not shown", () => {
  it("counts every hidden responder-and-code once, split into fixable and fit", () => {
    const content = mustBuild([
      poolResponse([quickItem("conversation.phone"), quickItem("other.no_spark"), easy()]),
      poolResponse([quickItem("fit.distance"), quickItem("other.external"), easy()]),
      poolResponse([interviewItem("other.always_on_their_phone", "negative", { kind: "fixable" }), easy()]),
      poolResponse([interviewItem("other.always_on_their_phone", "negative", { kind: "fixable" })]),
    ]);
    // conversation.phone (fixable), fit.distance (fit), other.no_spark and other.external (total only),
    // and the other.* label from two responders (two fixable comments).
    expect(content.notShown).toEqual({ total: 6, fixable: 3, fit: 1 });
  });

  it("uses the responder's own item kind for a hidden comment", () => {
    const content = mustBuild([
      poolResponse([interviewItem("conversation.too_heavy", "negative", { kind: "fit" }), easy()]),
      poolResponse([quickItem("fit.age", "negative", { kind: "external" }), easy()]),
      poolResponse([easy()]),
    ]);
    expect(content.notShown).toEqual({ total: 2, fixable: 0, fit: 1 });
  });
});

describe("buildReportContent: where interest changed", () => {
  it("shows stages that 2+ responders chose, most chosen first, then in stage order", () => {
    const content = mustBuild([
      poolResponse([easy()], { turningPointStage: "after" }),
      poolResponse([easy()], { turningPointStage: "after" }),
      poolResponse([easy()], { turningPointStage: "during" }),
      poolResponse([easy()], { turningPointStage: "during" }),
      poolResponse([easy()], { turningPointStage: "goodbye" }),
      poolResponse([easy()], { turningPointStage: "unspecified" }),
      poolResponse([easy()], { turningPointStage: "unspecified" }),
      poolResponse([easy()], { turningPointStage: null }),
      poolResponse([easy()], { turningPointStage: "first_impression" }),
      poolResponse([easy()], { turningPointStage: "first_impression" }),
      poolResponse([easy()], { turningPointStage: "first_impression" }),
    ]);
    expect(content.interestChanged).toEqual([
      { stage: "first_impression", label: "first impression", count: 3 },
      { stage: "during", label: "during the date", count: 2 },
      { stage: "after", label: "texting after", count: 2 },
    ]);
  });

  it("counts a grouped responder once, with the first stage they named", () => {
    const content = mustBuild([
      poolResponse([easy()], { identity: "g", turningPointStage: "unspecified" }),
      poolResponse([easy()], { identity: "g", turningPointStage: "goodbye" }),
      poolResponse([easy()], { identity: "g", turningPointStage: "during" }),
      poolResponse([easy()], { turningPointStage: "goodbye" }),
      poolResponse([easy()], { turningPointStage: "during" }),
    ]);
    expect(content.nResponses).toBe(3);
    expect(content.interestChanged).toEqual([{ stage: "goodbye", label: "at the goodbye", count: 2 }]);
  });
});

describe("buildReportContent: periods", () => {
  it("labels the all-time view and rejects anything that isn't a period", () => {
    const pool = [poolResponse([easy()]), poolResponse([easy()]), poolResponse([easy()])];
    expect(buildReportContent({ period: "all-time", responses: pool })?.period).toBe("all-time");
    expect(() => buildReportContent({ period: "2026-13", responses: pool })).toThrow();
    expect(() => buildReportContent({ period: "December", responses: pool })).toThrow();
  });
});
