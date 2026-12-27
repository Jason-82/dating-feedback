import Link from "next/link";
import type { TestExtractionLimits, TestRunResultView } from "@/lib/contracts";
import { Badge } from "../../../../_components/Badge";
import { COST_HINT, formatCost, formatLatency } from "../../../_components/ai/format";
import { AttemptCard } from "../../../_components/ai/AttemptCard";
import { CHANGE_LABELS } from "../../../_components/ai/plain-words";
import { FoundWords, resultHeadline, ScoreDetail } from "../../../cases/[caseId]/_components/CaseResults";

const CHANGE_TONE = { better: "positive", worse: "negative", same: "neutral", new: "neutral" } as const;

/**
 * One case in a run: how it went and how that changed since the previous run on the same model and
 * effort; expanding shows the score in detail, then each attempt with what the AI sent back.
 */
export function ResultRow({
  result,
  limits,
  needsDataRetention,
}: {
  result: TestRunResultView;
  limits: TestExtractionLimits;
  needsDataRetention: boolean;
}) {
  const ran = result.attempts.length > 0;
  return (
    <li className="flex flex-col gap-2 rounded-2xl border border-line bg-surface p-4">
      <div className="flex flex-col gap-1">
        <Link href={`/staff/test/cases/${result.caseId}`} prefetch={false} className="inline-flex min-h-11 items-center self-start font-medium text-accent underline-offset-4 hover:underline">
          {result.caseTitle}
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm font-medium">{resultHeadline(result)}</p>
          {result.change ? <Badge tone={CHANGE_TONE[result.change]}>{CHANGE_LABELS[result.change]}</Badge> : null}
        </div>
        {ran ? (
          <p className="text-sm text-muted">
            {`${result.latencyMs === null ? "" : `${formatLatency(result.latencyMs)} · `}`}
            <span title={COST_HINT}>{result.cost.usd === null ? "cost not known" : `${formatCost(result.cost)} (estimated)`}</span>
          </p>
        ) : null}
        <FoundWords result={result} />
      </div>
      {result.score || ran ? (
        <details className="rounded-xl border border-line">
          <summary className="flex min-h-11 cursor-pointer items-center px-3 text-sm font-medium">Show what it found and how</summary>
          <div className="flex flex-col gap-3 px-3 pb-3">
            {result.score ? <ScoreDetail score={result.score} /> : null}
            {result.attempts.map((attempt) => (
              <AttemptCard key={attempt.id} attempt={attempt} limits={limits} needsDataRetention={needsDataRetention} />
            ))}
          </div>
        </details>
      ) : null}
    </li>
  );
}
