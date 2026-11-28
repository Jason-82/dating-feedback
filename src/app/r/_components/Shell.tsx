import type { ReactNode } from "react";
import { Notice } from "@/components/ui";
import { OWNER_PREVIEW_BANNER } from "@/lib/copy";

/**
 * The responder pages' frame: one phone-width column, a slim header, the screen, and an optional
 * footer pinned to the bottom (Skip and Next, the chat box). No hooks, so the server can render it
 * too. In a preview, the banner sits on top of every screen.
 */
export function Shell({
  preview = false,
  header,
  footer,
  children,
}: {
  preview?: boolean;
  header?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="mx-auto flex w-full max-w-md flex-1 flex-col px-4">
      {preview ? (
        <Notice tone="warning" className="mt-3">
          {OWNER_PREVIEW_BANNER}
        </Notice>
      ) : null}
      <header className="flex min-h-12 items-center justify-between gap-3">{header}</header>
      <main className={footer ? "flex-1 pb-4" : "flex-1 pb-8"}>{children}</main>
      {footer ? (
        <div className="sticky bottom-0 -mx-4 border-t border-line bg-background px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {footer}
        </div>
      ) : null}
    </div>
  );
}

/** The app's name, quietly, so a responder knows what they opened. */
export function AppName({ name }: { name: string }) {
  return <span className="text-sm font-medium text-muted">{name}</span>;
}
