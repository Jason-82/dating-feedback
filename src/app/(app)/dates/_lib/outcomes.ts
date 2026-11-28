import { DISPLAY_OUTCOME_LABELS, ENDING_OUTCOMES, NO_REPLY_WAIT_DAYS, type DateOutcome } from "@/lib/domain";
import type { Choice } from "../_components/ChoiceList";

/**
 * What the outcome pickers offer (spec: Requester: log a date > Outcome rules). The server enforces
 * the rules; this only decides what to show: yes, no, waiting and not_asked at any time, and the two
 * endings only while the outcome is yes or already an ending, so they can't skip the 7-day wait.
 * Client-safe.
 */

const ALWAYS_OFFERED: readonly DateOutcome[] = ["yes", "no", "waiting", "not_asked"];

/** What each outcome leads to, for a date that has no link yet. */
const OUTCOME_HINTS: Record<DateOutcome, string> = {
  yes: "Nothing to send. If it ends later, you can mark who ended it.",
  no: "We'll offer a feedback link right away.",
  waiting: `We'll offer a link ${NO_REPLY_WAIT_DAYS} days after the day you asked, if there's still no reply.`,
  not_asked: "No link, and this date is left out of your yes rate.",
  ended: "We'll offer a feedback link.",
  i_ended: "No link: asking someone you left for feedback can read as self-serving.",
};

export function outcomeOptions(current: DateOutcome | null): DateOutcome[] {
  const endingsOpen = current === "yes" || (ENDING_OUTCOMES as readonly (DateOutcome | null)[]).includes(current);
  return endingsOpen ? [...ALWAYS_OFFERED, ...ENDING_OUTCOMES] : [...ALWAYS_OFFERED];
}

/** Radio choices for outcomes, with what each leads to unless the date already has its link. */
export function outcomeChoices<V extends string>(outcomes: readonly (DateOutcome & V)[], withHints: boolean): Choice<V>[] {
  return outcomes.map((outcome) => ({
    value: outcome,
    label: DISPLAY_OUTCOME_LABELS[outcome],
    hint: withHints ? OUTCOME_HINTS[outcome] : undefined,
  }));
}

/** True for a real "YYYY-MM-DD" day between `min` and `max` (both inclusive). */
export function isDayBetween(value: string, min: string, max: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return false;
  return value >= min && value <= max;
}
