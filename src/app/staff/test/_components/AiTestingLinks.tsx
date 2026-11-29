import Link from "next/link";
import type { TestToolsOverview } from "@/lib/contracts";
import { plural } from "./ai/format";

const LINK = "inline-flex min-h-11 items-center font-medium text-accent underline-offset-4 hover:underline";

/**
 * The way into the AI testing tools: Answers with how many are still to grade, Test cases with how
 * many there are, and the run going now, if one is. Counts only. Links never prefetch: opening a
 * run's page writes the staff access log.
 */
export function AiTestingLinks({ overview }: { overview: TestToolsOverview }) {
  const { answers, toGrade, testCases: cases, activeRunId } = overview;
  return (
    <ul className="flex flex-col">
      <li>
        <Link href="/staff/test/answers" prefetch={false} className={LINK}>
          {answersLinkText(answers, toGrade)}
        </Link>
      </li>
      <li>
        <Link href="/staff/test/cases" prefetch={false} className={LINK}>
          {casesLinkText(cases)}
        </Link>
      </li>
      {activeRunId ? (
        <li>
          <Link href={`/staff/test/runs/${activeRunId}`} prefetch={false} className={LINK}>
            A test-case run is going
          </Link>
        </li>
      ) : null}
    </ul>
  );
}

/** "Answers (6 to grade)". */
export function answersLinkText(answers: number, toGrade: number): string {
  if (answers === 0) return "Answers (none yet)";
  return toGrade === 0 ? `Answers (${plural(answers, "answer")}, none to grade)` : `Answers (${toGrade} to grade)`;
}

/** "Test cases (12)". */
export function casesLinkText(cases: number): string {
  return cases === 0 ? "Test cases (none yet)" : `Test cases (${cases})`;
}
