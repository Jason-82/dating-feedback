import type { ReactNode } from "react";
import { cx } from "@/components/ui";
import { STOPPED_STATUS_NOTE } from "@/lib/copy";
import { DISPLAY_OUTCOME_LABELS, LINK_STATUS_LABELS, type DisplayOutcome, type LinkStatus } from "@/lib/domain";

/** Small labels for a date's outcome and its link's status. Server- and client-safe. */

type Tone = "neutral" | "info" | "warning";

const TONES: Record<Tone, string> = {
  neutral: "bg-surface-2 text-foreground",
  info: "bg-accent-soft text-foreground",
  warning: "bg-warning-soft text-foreground",
};

export function Badge({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span className={cx("inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium", TONES[tone])}>
      {children}
    </span>
  );
}

/** The requester's own outcome as they see it ("No reply" once a waiting date passes 7 days). */
export function outcomeText(displayOutcome: DisplayOutcome | null): string {
  return displayOutcome ? DISPLAY_OUTCOME_LABELS[displayOutcome] : "Not logged yet";
}

const LINK_TONES: Record<LinkStatus, Tone> = {
  live: "info",
  expired: "neutral",
  stopped: "warning",
  wrong_person: "warning",
};

/**
 * A link's status and nothing else about it (CLAUDE.md invariant 2): Link sent, Expired, Stopped or
 * Wrong person, never whether it was opened or answered. A stopped link reads as the spec's note.
 */
export function LinkStatus({ status, label = "Feedback link" }: { status: LinkStatus; label?: string }) {
  if (status === "stopped") {
    return <p className="rounded-xl bg-warning-soft px-3 py-2 text-sm">{STOPPED_STATUS_NOTE}</p>;
  }
  return (
    <p className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-muted">{label}</span>
      <Badge tone={LINK_TONES[status]}>{LINK_STATUS_LABELS[status]}</Badge>
    </p>
  );
}
