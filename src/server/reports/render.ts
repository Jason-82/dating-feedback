import type { ReportContent, ReportLine } from "@/lib/contracts";
import { ALL_TIME_PERIOD, monthName } from "./periods";

/**
 * Plain-text rendering of report content in the spec's report format (spec: Report format), for
 * the export and any text surface. It reads only the content, which already holds nothing but
 * fixed display lines, stage labels and counts, so the text can't say more than the report does.
 *
 *   December report: 4 responses
 *
 *   What works
 *     Easy to talk to (3 of 4)
 *
 *   To work on
 *     Talked about work a lot, during the date (3 of 4), fixable
 *
 *   Where interest changed: during the date (2), texting after (2)
 *   Not shown: 3 one-off comments (2 fixable, 1 fit)
 *
 * Empty sections, and the last two lines when they'd be empty, are left out.
 */

type SectionKey = keyof ReportContent["sections"];

export const REPORT_SECTION_TITLES: Record<SectionKey, string> = {
  works: "What works",
  workOn: "To work on",
  fit: "Fit",
  other: "Other reasons",
};

/** Positives first, then what to work on, then fit, then the rest. */
const SECTION_ORDER: readonly SectionKey[] = ["works", "workOn", "fit", "other"];

const INDENT = "  ";

export function renderReportText(content: ReportContent): string {
  const blocks: string[][] = [[header(content)]];
  for (const key of SECTION_ORDER) {
    const lines = content.sections[key];
    if (lines.length > 0) blocks.push([REPORT_SECTION_TITLES[key], ...lines.map((line) => INDENT + formatLine(line, key))]);
  }
  const footer = [interestChangedLine(content.interestChanged), notShownLine(content.notShown)].filter(
    (line): line is string => line !== null,
  );
  if (footer.length > 0) blocks.push(footer);
  return blocks.map((block) => block.join("\n")).join("\n\n");
}

function header(content: ReportContent): string {
  const title = content.period === ALL_TIME_PERIOD ? "All-time view" : `${monthName(content.period)} report`;
  return `${title}: ${plural(content.nResponses, "response", "responses")}`;
}

/**
 * "Talked about work a lot, during the date (3 of 4), fixable": the display line, its stage when
 * one is shown, the count, and for lines to work on, their kind. Fit lines are labeled by their
 * section instead.
 */
function formatLine(line: ReportLine, section: SectionKey): string {
  const stage = line.stageLabel ? `, ${line.stageLabel}` : "";
  const kind = section === "workOn" ? `, ${line.kind}` : "";
  return `${line.line}${stage} (${line.count} of ${line.of})${kind}`;
}

function interestChangedLine(changes: ReportContent["interestChanged"]): string | null {
  if (changes.length === 0) return null;
  return `Where interest changed: ${changes.map((change) => `${change.label} (${change.count})`).join(", ")}`;
}

/** "Not shown: 3 one-off comments (2 fixable, 1 fit)"; the split leaves out kinds with none. */
function notShownLine(notShown: ReportContent["notShown"]): string | null {
  if (notShown.total <= 0) return null;
  const split = [notShown.fixable > 0 ? `${notShown.fixable} fixable` : null, notShown.fit > 0 ? `${notShown.fit} fit` : null].filter(
    (part): part is string => part !== null,
  );
  const comments = plural(notShown.total, "one-off comment", "one-off comments");
  return `Not shown: ${comments}${split.length > 0 ? ` (${split.join(", ")})` : ""}`;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}
