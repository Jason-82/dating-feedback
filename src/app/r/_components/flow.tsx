"use client";

import { createContext, use, useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { cx } from "@/components/ui";
import { REPORT_SAFETY, safetyLinkSubtext } from "@/lib/copy";
import { AppName, Shell } from "./Shell";

/** What every responder screen needs to know about the page it is on. */
export interface Flow {
  preview: boolean;
  appName: string;
  /** Null on expired and closed pages, which don't know whose link it was. */
  firstName: string | null;
  /** True after the first screen change: each new screen then takes focus, so screen readers follow. */
  focusHeadings: boolean;
  /** Opens the safety form over the current screen, or null where it isn't available. */
  openSafety: (() => void) | null;
}

const FlowContext = createContext<Flow | null>(null);

export function FlowProvider({ value, children }: { value: Flow; children: ReactNode }) {
  return <FlowContext value={value}>{children}</FlowContext>;
}

export function useFlow(): Flow {
  const flow = use(FlowContext);
  if (!flow) throw new Error("useFlow outside FlowProvider");
  return flow;
}

/** Shell with the flow's preview banner, and the app name when the screen has no header of its own. */
export function Frame({ header, footer, children }: { header?: ReactNode; footer?: ReactNode; children: ReactNode }) {
  const flow = useFlow();
  return (
    <Shell preview={flow.preview} header={header ?? <AppName name={flow.appName} />} footer={footer}>
      {children}
    </Shell>
  );
}

const HEADING_SIZES = {
  page: "text-2xl font-semibold",
  step: "text-xl font-semibold",
  bar: "text-base font-semibold",
  /** A screen whose heading is its whole message (expired, closed, under 18). */
  message: "text-xl font-medium leading-relaxed",
} as const;

/** A screen's h1. After a screen change it takes focus, so the new screen is announced. */
export function ScreenHeading({
  children,
  size = "page",
  className,
  id,
}: {
  children: ReactNode;
  size?: keyof typeof HEADING_SIZES;
  className?: string;
  id?: string;
}) {
  const { focusHeadings } = useFlow();
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusHeadings) ref.current?.focus();
  }, [focusHeadings]);
  return (
    <h1 ref={ref} id={id} tabIndex={-1} className={cx("tracking-tight outline-none", HEADING_SIZES[size], className)}>
      {children}
    </h1>
  );
}

/** "Report a safety concern" as a compact header link (quick steps, chat, forms). */
export function SafetyHeaderLink() {
  const { openSafety } = useFlow();
  if (!openSafety) return null;
  return (
    <button
      type="button"
      onClick={openSafety}
      className="min-h-11 rounded-lg px-1 text-sm text-accent underline-offset-4 hover:underline"
    >
      {REPORT_SAFETY}
    </button>
  );
}

/** "Report a safety concern" with its line saying where it goes (landing, thank-you and end screens). */
export function SafetyEntry({ className }: { className?: string }) {
  const { openSafety, firstName } = useFlow();
  if (!openSafety) return null;
  return (
    <div className={className}>
      <button
        type="button"
        onClick={openSafety}
        className="min-h-11 rounded-lg text-left font-medium text-accent underline underline-offset-4"
      >
        {REPORT_SAFETY}
      </button>
      <p className="text-sm text-muted">{safetyNote(firstName)}</p>
    </div>
  );
}

/** Where a safety report goes. Expired and closed pages don't know the first name. */
export function safetyNote(firstName: string | null): string {
  return firstName ? safetyLinkSubtext(firstName) : "Goes to our safety team, never to the person you went out with.";
}

const noSubscription = () => () => {};

/**
 * "December 5" in the viewer's own time zone. The server doesn't know that zone, so it renders the
 * UTC day and the browser swaps in its own right after hydration (no mismatch warning).
 */
export function useLocalDay(iso: string): string {
  return useSyncExternalStore(
    noSubscription,
    () => formatDay(iso),
    () => formatDay(iso, "UTC"),
  );
}

function formatDay(iso: string, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", timeZone }).format(new Date(iso));
}

/** A small inline spinner for custom buttons (the kit's Button has its own). */
export function Spinner() {
  return <span className="size-4 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />;
}
