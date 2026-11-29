import Link from "next/link";
import type { ReactNode } from "react";
import { cx } from "./cx";

/** Mobile-first page container: one readable column, generous tap targets, optional back link and title. */
export function PageShell({
  title,
  subtitle,
  back,
  actions,
  children,
  width = "md",
}: {
  title?: string;
  subtitle?: ReactNode;
  /** `prefetch: false` for a page whose opening must be the person's own doing (the staff console's). */
  back?: { href: string; label: string; prefetch?: false };
  actions?: ReactNode;
  children: ReactNode;
  width?: "md" | "lg";
}) {
  return (
    <main className={cx("mx-auto w-full flex-1 px-4 pb-16 pt-6", width === "lg" ? "max-w-3xl" : "max-w-md")}>
      {back ? (
        <Link href={back.href} prefetch={back.prefetch} className="mb-4 inline-flex min-h-11 items-center text-sm text-muted hover:text-foreground">
          ← {back.label}
        </Link>
      ) : null}
      {title ? (
        <header className="mb-6 flex items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
            {subtitle ? <p className="mt-1 text-muted">{subtitle}</p> : null}
          </div>
          {actions}
        </header>
      ) : null}
      {children}
    </main>
  );
}
