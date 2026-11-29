import type { TestAttemptView, TestDroppedItemView, TestExtractionLimits, TestItemView } from "@/lib/contracts";
import { Notice, cx } from "@/components/ui";
import { COST_HINT, formatCost, formatLatency, formatTokens, plural, TOKENS_HINT } from "./format";
import {
  attemptOutcomeText,
  confidenceText,
  droppedThemeTitle,
  dropReasonText,
  EFFORT_LABELS,
  KIND_WORDS,
  PARAPHRASE_CHANGE_TEXT,
  POLARITY_WORDS,
  SPECIFICITY_WORDS,
  STAGE_WORDS,
  themeText,
} from "./plain-words";

/**
 * One extraction attempt: how it went, the model, effort, time, tokens and cost, what the AI sent
 * back, and the themes it kept and dropped. No hooks, so server and client pages can both use it.
 * Model output renders only as text, never as HTML.
 */
export function AttemptCard({
  attempt,
  limits,
  needsDataRetention = false,
  title,
}: {
  attempt: TestAttemptView;
  limits: TestExtractionLimits;
  /** The catalog marks the model as needing data retention at the provider: a 400 then says so. */
  needsDataRetention?: boolean;
  title?: string;
}) {
  const outcome = attemptOutcomeText(
    attempt.outcome,
    { configProblem: attempt.configProblem, httpStatus: attempt.httpStatus, model: attempt.modelLabel, needsDataRetention },
    limits,
  );
  return (
    <article className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4">
      <div className="flex flex-col gap-1">
        <p className="font-medium">
          {title ?? `Attempt ${attempt.attempt}`}: {outcome}
        </p>
        <p className="text-sm text-muted">
          {attempt.modelLabel} · {EFFORT_LABELS[attempt.effort]} · {formatLatency(attempt.latencyMs)} ·{" "}
          <span title={TOKENS_HINT}>{formatTokens(attempt.usage)}</span> ·{" "}
          <span title={COST_HINT}>{attempt.cost.usd === null ? "cost not known" : `${formatCost(attempt.cost)} (estimated)`}</span>
        </p>
        {attempt.servedModel && attempt.servedModel !== attempt.model ? (
          <p className="text-sm text-muted">{`Answered by ${attempt.servedModel}.`}</p>
        ) : null}
        {attempt.fallbackUsed ? (
          <p className="text-sm text-muted">A fallback model answered part of it, so the cost is approximate.</p>
        ) : null}
        {attempt.issues.length > 0 ? (
          <ul className="list-disc pl-5 text-sm text-muted">
            {attempt.issues.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        ) : null}
        {attempt.safetyFlag ? <p className="text-sm">Flagged a safety concern: nothing from it would be kept.</p> : null}
        {attempt.turningPointStage ? (
          <p className="text-sm">{`Where their interest changed: ${STAGE_WORDS[attempt.turningPointStage].toLowerCase()}.`}</p>
        ) : null}
      </div>

      {attempt.unreadable ? <Notice tone="warning">{"This attempt's stored content couldn't be decrypted."}</Notice> : null}

      {attempt.rawReply !== null ? (
        <details className="rounded-xl border border-line">
          <summary className="flex min-h-11 cursor-pointer items-center px-3 text-sm font-medium">Show what the AI sent back</summary>
          <pre className="max-h-96 overflow-auto whitespace-pre px-3 pb-3 text-xs">{prettyReply(attempt.rawReply)}</pre>
        </details>
      ) : null}

      {attempt.kept !== null ? (
        <section className="flex flex-col gap-2">
          <p className="text-sm font-medium">{`Kept: ${plural(attempt.kept.length, "theme")}`}</p>
          {attempt.kept.length > 0 ? (
            <ul className="flex flex-col gap-2">
              {attempt.kept.map((item) => (
                <KeptItem key={`${item.index ?? "stored"}:${item.code}:${item.polarity}`} item={item} />
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}

      {attempt.dropped !== null && attempt.dropped.length > 0 ? (
        <section className="flex flex-col gap-2">
          <p className="text-sm font-medium">{`Dropped: ${plural(attempt.dropped.length, "theme")}`}</p>
          <ul className="flex flex-col gap-2">
            {attempt.dropped.map((item) => (
              <DroppedItem key={item.index} item={item} limits={limits} />
            ))}
          </ul>
        </section>
      ) : null}
    </article>
  );
}

function KeptItem({ item }: { item: TestItemView }) {
  return (
    <li className="rounded-xl bg-surface-2 px-3 py-2 text-sm">
      <p className="font-medium">{themeText(item)}</p>
      <p className="text-muted">
        {POLARITY_WORDS[item.polarity]} · {KIND_WORDS[item.kind]} · {STAGE_WORDS[item.stage]} · {SPECIFICITY_WORDS[item.specificity as 0 | 1 | 2] ?? item.specificity} ·{" "}
        {confidenceText(item.confidence)}
      </p>
      {item.paraphrase !== null ? <p className="mt-1">{`The AI's summary (internal only): ${item.paraphrase}`}</p> : null}
      {item.paraphraseChange !== null && item.paraphraseChange !== "same" ? (
        <p className={cx("text-muted", item.paraphrase === null && "mt-1")}>{PARAPHRASE_CHANGE_TEXT[item.paraphraseChange]}</p>
      ) : null}
    </li>
  );
}

function DroppedItem({ item, limits }: { item: TestDroppedItemView; limits: TestExtractionLimits }) {
  const side = item.wrote.polarity === "positive" || item.wrote.polarity === "negative" ? POLARITY_WORDS[item.wrote.polarity] : item.wrote.polarity;
  return (
    <li className="rounded-xl border border-line px-3 py-2 text-sm">
      <p className="font-medium">{droppedThemeTitle(item)}</p>
      <p className="text-muted">
        {`Item ${item.index + 1} · ${side} · as written: ${item.wrote.code}`}
      </p>
      <p className="mt-1">{dropReasonText(item, limits)}</p>
      {item.wrote.paraphrase ? <p className="mt-1 text-muted">{`Its summary, as written: ${item.wrote.paraphrase}`}</p> : null}
    </li>
  );
}

/** The reply indented when it is JSON, as it came back otherwise. */
function prettyReply(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}
