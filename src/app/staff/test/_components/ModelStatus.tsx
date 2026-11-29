import type { TestCallView, TestModelStatus } from "@/lib/contracts";
import { TEST_TOOLS, type LlmConfigProblem, type LlmFailureReason, type TestStatusHeadline } from "@/lib/domain";
import { cx } from "@/components/ui";
import { formatDateTime } from "../../_components/format";
import { formatAgo, formatCost, formatLatency, formatTokens, plural } from "./ai/format";
import { hourText, PURPOSE_LABELS, RESPONDERS_TEXT, statusHeadlineText } from "./ai/plain-words";
import { CheckModel } from "./CheckModel";

/**
 * "Is the AI answering?": the headline in plain words, which questions responders are getting, the
 * hour's model calls, a line per purpose, the latest calls, and "Check the model now". Everything
 * comes from the content-free call log, so nothing here shows what anyone said. Call times are real
 * time (`now` is too); the hour is the ceiling's, on the test clock.
 */
export function ModelStatus({ status, now }: { status: TestModelStatus; now: string }) {
  const at = new Date(now);
  return (
    <div className="flex flex-col gap-4">
      <p className={cx("rounded-xl px-4 py-3 font-medium", HEADLINE_TONES[status.headline.code])}>{statusHeadlineText(status, at)}</p>
      <div className="flex flex-col gap-1 text-sm">
        <p>{RESPONDERS_TEXT[status.responders]}</p>
        <p className="text-muted">{configuredText(status.configured)}</p>
        <p className="text-muted">{hourText(status.hour)}</p>
      </div>
      <ul className="flex flex-col gap-2 text-sm">
        {status.purposes.map((line) => (
          <li key={line.purpose}>
            <span className="font-medium">{PURPOSE_LABELS[line.purpose]}: </span>
            {purposeText(line, at)}
          </li>
        ))}
      </ul>
      <details className="rounded-xl border border-line bg-surface-2 px-4 py-2 text-sm">
        <summary className="flex min-h-11 cursor-pointer items-center font-medium">{recentSummaryText(status.recent.length)}</summary>
        {status.recent.length === 0 ? (
          <p className="pb-2 text-muted">None yet.</p>
        ) : (
          <ol className="flex flex-col gap-2 pb-2">
            {status.recent.map((call) => (
              <li key={call.id}>{recentCallText(call)}</li>
            ))}
          </ol>
        )}
      </details>
      <p className="text-sm text-muted">{CALL_LOG_TEXT}</p>
      <CheckModel models={status.checkModels} />
    </div>
  );
}

export const CALL_LOG_TEXT =
  `Every call to the AI is listed here for ${TEST_TOOLS.callLogDays} days: what it was for, the model, whether it worked and how ` +
  "long it took. Never what was said. Times are real time.";

const HEADLINE_TONES: Record<TestStatusHeadline, string> = {
  none: "bg-accent-soft",
  ok: "bg-positive-soft",
  config_error: "bg-negative-soft",
  over_budget: "bg-warning-soft",
  unreliable: "bg-warning-soft",
  timeout: "bg-warning-soft",
  refusal: "bg-warning-soft",
  max_tokens: "bg-warning-soft",
  provider_error: "bg-warning-soft",
  empty: "bg-warning-soft",
};

/** "Chats use <model label> at low effort; theme extraction uses <model label> at medium effort." */
export function configuredText(configured: TestModelStatus["configured"]): string {
  return (
    `Chats use ${configured.interview.label} at ${configured.interview.effort} effort; ` +
    `theme extraction uses ${configured.extraction.label} at ${configured.extraction.effort} effort.`
  );
}

const PROBLEM_WORDS: Record<LlmConfigProblem, string> = {
  authentication: "the API key was refused",
  permission: "the key lacks permission",
  model_not_found: "the model isn't known to this key",
  billing: "billing",
  spend_limit: "the spend limit was reached",
  account_on_hold: "the account is on hold",
};

const FAILURE_WORDS: Record<Exclude<LlmFailureReason, "provider_error" | "config_error">, string> = {
  refusal: "the model declined",
  timeout: "it timed out",
  max_tokens: "cut off: it ran out of room",
  empty: "the reply was empty",
  over_budget: "not sent: this hour's limit on model calls was used up",
};

/** How one call went, in a few words: "worked", "provider error 529", "refused: billing". */
export function callOutcomeText(call: Pick<TestCallView, "outcome" | "configProblem" | "httpStatus">): string {
  switch (call.outcome) {
    case "ok":
      return "worked";
    case "config_error":
      return `refused: ${call.configProblem ? PROBLEM_WORDS[call.configProblem] : "the setup"}`;
    case "provider_error":
      return call.httpStatus === null ? "provider error" : `provider error ${call.httpStatus}`;
    default:
      return FAILURE_WORDS[call.outcome];
  }
}

/**
 * "last call 5 minutes ago (worked, <model label>, 1.2 s). Last hour: 3 calls, 3 worked. Last 24 hours:
 * 12 calls, ≈ $0.04." Calls the hourly ceiling refused went nowhere, so the hour counts them apart.
 */
export function purposeText(line: TestModelStatus["purposes"][number], now: Date): string {
  if (!line.last) return `no calls in the last ${TEST_TOOLS.callLogDays} days.`;
  const about = [callOutcomeText(line.last), line.last.modelLabel, ...(sent(line.last) ? [formatLatency(line.last.latencyMs)] : [])];
  const last = `last call ${formatAgo(line.last.at, now)} (${about.join(", ")}).`;
  const unsent = line.lastHour.notSent > 0 ? `; ${line.lastHour.notSent} not sent, the hour's limit being used up` : "";
  const hour = `Last hour: ${plural(line.lastHour.calls, "call")}, ${line.lastHour.ok} worked${unsent}.`;
  const cost = line.last24h.cost.usd === null || line.last24h.calls === 0 ? "" : `, ${formatCost(line.last24h.cost)}`;
  return `${last} ${hour} Last 24 hours: ${plural(line.last24h.calls, "call")}${cost}.`;
}

/** A call the hourly ceiling refused never went out, so it has no time worth showing. */
function sent(call: Pick<TestCallView, "outcome">): boolean {
  return call.outcome !== "over_budget";
}

function recentSummaryText(count: number): string {
  return count === 0 ? "The latest calls" : `The latest ${plural(count, "call")}`;
}

/** "Nov 29, 2026, 2:02 PM UTC · Interview questions · <model label> at low effort · worked · 1.2 s · 3,412 in · 812 out · ≈ $0.0012". */
export function recentCallText(call: TestCallView): string {
  const parts = [
    formatDateTime(call.at),
    PURPOSE_LABELS[call.purpose],
    `${call.modelLabel} at ${call.effort} effort${call.fallbackUsed ? " (a fallback model answered)" : ""}`,
    callOutcomeText(call),
    ...(sent(call) ? [formatLatency(call.latencyMs)] : []),
  ];
  if (call.usage) parts.push(formatTokens(call.usage), formatCost(call.cost));
  return parts.join(" · ");
}
