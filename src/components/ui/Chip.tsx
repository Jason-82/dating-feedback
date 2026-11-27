"use client";

import type { ReactNode } from "react";
import { cx } from "./cx";

/** A selectable pill (quick option taps, filters). Uses aria-pressed so screen readers announce the state. */
export function ToggleChip({
  selected,
  disabled,
  onToggle,
  children,
}: {
  selected: boolean;
  disabled?: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled && !selected}
      onClick={onToggle}
      className={cx(
        "min-h-11 rounded-full border px-4 py-2 text-left text-sm transition-colors disabled:opacity-40",
        selected ? "border-accent bg-accent text-accent-foreground" : "border-line bg-surface hover:bg-surface-2",
      )}
    >
      {children}
    </button>
  );
}
