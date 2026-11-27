import type { ReactNode } from "react";
import { cx } from "./cx";

type Tone = "info" | "success" | "warning" | "error";
const tones: Record<Tone, string> = {
  info: "bg-accent-soft text-foreground",
  success: "bg-positive-soft text-foreground",
  warning: "bg-warning-soft text-foreground",
  error: "bg-negative-soft text-foreground",
};

export function Notice({ tone = "info", title, children, className }: { tone?: Tone; title?: string; children?: ReactNode; className?: string }) {
  return (
    <div className={cx("rounded-xl px-4 py-3 text-sm", tones[tone], className)} role={tone === "error" ? "alert" : "status"}>
      {title ? <p className="font-medium">{title}</p> : null}
      {children ? <div className={title ? "mt-1" : undefined}>{children}</div> : null}
    </div>
  );
}
