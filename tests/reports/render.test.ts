import { describe, expect, it } from "vitest";
import type { ReportContent, ReportLine } from "@/lib/contracts";
import { buildReportContent } from "@/server/reports/pooling";
import { renderReportText } from "@/server/reports/render";
import { interviewItem, poolResponse, quickItem } from "./support";

/** The spec's example report (spec: Report format), verbatim. */
const SPEC_EXAMPLE = [
  "December report: 4 responses",
  "",
  "What works",
  "  Easy to talk to (3 of 4)",
  "  Planned the date well (2 of 4)",
  "",
  "To work on",
  "  Talked about work a lot, during the date (3 of 4), fixable",
  "  Slow to follow up, texting after (2 of 4), fixable",
  "",
  "Fit",
  "  Different life stage or goals (2 of 4)",
  "",
  "Where interest changed: during the date (2), texting after (2)",
  "Not shown: 3 one-off comments (2 fixable, 1 fit)",
].join("\n");

function line(overrides: Partial<ReportLine> & Pick<ReportLine, "code" | "line">): ReportLine {
  return { polarity: "negative", kind: "fixable", stage: null, stageLabel: null, count: 2, of: 3, ...overrides };
}

function content(overrides: Partial<ReportContent> = {}): ReportContent {
  return {
    version: 1,
    period: "2026-12",
    nResponses: 3,
    sections: { works: [], workOn: [], fit: [], other: [] },
    interestChanged: [],
    notShown: { total: 0, fixable: 0, fit: 0 },
    ...overrides,
  };
}

describe("renderReportText", () => {
  it("renders the spec's example report from pooled responses", () => {
    const easy = quickItem("positive.easy_to_talk_to", "positive");
    const planned = quickItem("planning.initiative", "positive");
    const workTalkDuring = interviewItem("conversation.work_talk", "negative", { stage: "during" });
    const slowAfter = interviewItem("followup.slow", "negative", { stage: "after" });
    const lifeStage = quickItem("fit.life_stage");

    const built = buildReportContent({
      period: "2026-12",
      responses: [
        poolResponse([easy, planned, workTalkDuring, quickItem("conversation.phone")], { turningPointStage: "during" }),
        poolResponse([easy, workTalkDuring, lifeStage, quickItem("energy.nerves")], { turningPointStage: "during" }),
        poolResponse([easy, quickItem("conversation.work_talk"), slowAfter, quickItem("fit.distance")], { turningPointStage: "after" }),
        poolResponse([planned, slowAfter, lifeStage], { turningPointStage: "after" }),
      ],
    });
    if (!built) throw new Error("expected a report");
    expect(renderReportText(built)).toBe(SPEC_EXAMPLE);
  });

  it("leaves out empty sections and empty closing lines", () => {
    const text = renderReportText(
      content({ sections: { works: [line({ code: "positive.fun", line: "Fun to be with", polarity: "positive", count: 3 })], workOn: [], fit: [], other: [] } }),
    );
    expect(text).toBe(["December report: 3 responses", "", "What works", "  Fun to be with (3 of 3)"].join("\n"));
  });

  it("still says how many comments were held back when nothing can be shown", () => {
    expect(renderReportText(content({ notShown: { total: 4, fixable: 3, fit: 0 } }))).toBe(
      ["December report: 3 responses", "", "Not shown: 4 one-off comments (3 fixable)"].join("\n"),
    );
    expect(renderReportText(content({ notShown: { total: 2, fixable: 0, fit: 0 } }))).toBe(
      ["December report: 3 responses", "", "Not shown: 2 one-off comments"].join("\n"),
    );
  });

  it("renders other reasons, stages on any line, singular counts and the all-time header", () => {
    const text = renderReportText(
      content({
        period: "all-time",
        nResponses: 5,
        sections: {
          works: [
            line({
              code: "positive.easy_to_talk_to",
              line: "Easy to talk to",
              polarity: "positive",
              stage: "first_impression",
              stageLabel: "first impression",
              of: 5,
            }),
          ],
          workOn: [],
          fit: [line({ code: "fit.values", line: "Different values", kind: "fit", of: 5 })],
          other: [line({ code: "other.no_spark", line: "No spark, no specific reason", kind: "no_spark", count: 3, of: 5 })],
        },
        interestChanged: [{ stage: "goodbye", label: "at the goodbye", count: 2 }],
        notShown: { total: 1, fixable: 0, fit: 1 },
      }),
    );
    expect(text).toBe(
      [
        "All-time view: 5 responses",
        "",
        "What works",
        "  Easy to talk to, first impression (2 of 5)",
        "",
        "Fit",
        "  Different values (2 of 5)",
        "",
        "Other reasons",
        "  No spark, no specific reason (3 of 5)",
        "",
        "Where interest changed: at the goodbye (2)",
        "Not shown: 1 one-off comment (1 fit)",
      ].join("\n"),
    );
  });
});
