import type { ReportContent, ReportLine } from "@/lib/contracts";
import { FIT_NOTE } from "@/lib/copy";
import { REPORT_SECTION_TITLES } from "@/server/reports/render";
import { countOf } from "../../dates/_lib/format";

/**
 * A released report or the all-time view, in the spec's report format (spec: Report format). It
 * reads only the frozen content, which holds nothing but fixed display lines, stage labels and
 * counts, so the page can't show more than the report does: never anyone's words.
 */

type SectionKey = keyof ReportContent["sections"];

/** Positives first, then what to work on, then fit, then the rest. */
const SECTION_ORDER: readonly SectionKey[] = ["works", "workOn", "fit", "other"];

export function ReportBody({ content }: { content: ReportContent }) {
  const sections = SECTION_ORDER.filter((key) => content.sections[key].length > 0);
  const interestChanged = interestChangedLine(content.interestChanged);
  const notShown = notShownLine(content.notShown);
  return (
    <div className="flex flex-col gap-6">
      {sections.length === 0 ? <p>No theme was raised by 2 or more people this time.</p> : null}
      {sections.map((key) => (
        <section key={key} aria-labelledby={`section-${key}`} className="flex flex-col gap-2">
          <h2 id={`section-${key}`} className="text-lg font-semibold">
            {REPORT_SECTION_TITLES[key]}
          </h2>
          {key === "fit" ? <p className="text-sm text-muted">{FIT_NOTE}</p> : null}
          <ul className="flex flex-col gap-2">
            {content.sections[key].map((line) => (
              <li key={`${line.code}:${line.polarity}`} className="rounded-xl border border-line bg-surface px-4 py-3">
                {formatLine(line, key)}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {interestChanged || notShown ? (
        <div className="flex flex-col gap-1 text-sm text-muted">
          {interestChanged ? <p>{interestChanged}</p> : null}
          {notShown ? <p>{notShown}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * "Talked about work a lot, during the date (3 of 4), fixable": the display line, its stage when
 * one is shown, and the count. Lines to work on are the fixable ones, and say so; fit lines are
 * labeled by their section instead.
 */
function formatLine(line: ReportLine, section: SectionKey): string {
  const stage = line.stageLabel ? `, ${line.stageLabel}` : "";
  const fixable = section === "workOn" ? ", fixable" : "";
  return `${line.line}${stage} (${line.count} of ${line.of})${fixable}`;
}

function interestChangedLine(changes: ReportContent["interestChanged"]): string | null {
  if (changes.length === 0) return null;
  return `Where interest changed: ${changes.map((change) => `${change.label} (${change.count})`).join(", ")}`;
}

/** "Not shown: 3 one-off comments (2 fixable, 1 fit)", leaving out parts with none. */
function notShownLine(notShown: ReportContent["notShown"]): string | null {
  if (notShown.total <= 0) return null;
  const split = [notShown.fixable > 0 ? `${notShown.fixable} fixable` : null, notShown.fit > 0 ? `${notShown.fit} fit` : null].filter(
    (part): part is string => part !== null,
  );
  return `Not shown: ${countOf(notShown.total, "one-off comment")}${split.length > 0 ? ` (${split.join(", ")})` : ""}`;
}
