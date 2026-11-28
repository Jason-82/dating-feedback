import type { ReactNode } from "react";
import { cx } from "@/components/ui";

type Tone = "neutral" | "positive" | "warning" | "negative";

const tones: Record<Tone, string> = {
  neutral: "border-line bg-surface-2 text-foreground",
  positive: "border-positive bg-positive-soft text-foreground",
  warning: "border-warning bg-warning-soft text-foreground",
  negative: "border-negative bg-negative-soft text-foreground",
};

/** A short status label. The words carry the meaning; the color only repeats it. */
export function Badge({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span className={cx("inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium", tones[tone])}>
      {children}
    </span>
  );
}
