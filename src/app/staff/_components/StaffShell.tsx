import Link from "next/link";
import type { ReactNode } from "react";
import { cx, PageShell } from "@/components/ui";
import { SignOutButton } from "./SignOutButton";

export type StaffSection = "queue" | "taxonomy" | "metrics";

const SECTIONS: { section: StaffSection; href: string; label: string }[] = [
  { section: "queue", href: "/staff", label: "Queue" },
  { section: "taxonomy", href: "/staff/taxonomy", label: "Taxonomy" },
  { section: "metrics", href: "/staff/metrics", label: "Metrics" },
];

/**
 * The signed-in console frame: the staff nav above one readable column. Links never prefetch:
 * opening some of these pages writes the staff access log, which must record only pages staff opened.
 */
export function StaffShell({
  current,
  title,
  subtitle,
  back,
  children,
}: {
  current: StaffSection;
  title: string;
  subtitle?: ReactNode;
  back?: { href: string; label: string };
  children: ReactNode;
}) {
  return (
    <>
      <a
        href="#staff-content"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-2 focus:z-10 focus:rounded-lg focus:bg-surface focus:px-4 focus:py-3 focus:text-sm focus:font-medium"
      >
        Skip to content
      </a>
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-x-4 gap-y-1 px-4 py-1">
          <p className="mr-auto py-2 text-sm font-semibold">Moderation console</p>
          <nav aria-label="Staff console">
            <ul className="flex flex-wrap items-center gap-1">
              {SECTIONS.map((item) => (
                <li key={item.section}>
                  <Link
                    href={item.href}
                    prefetch={false}
                    aria-current={item.section === current ? "page" : undefined}
                    className={cx(
                      "inline-flex min-h-11 items-center rounded-xl px-3 text-sm",
                      item.section === current ? "bg-surface-2 font-medium text-foreground" : "text-muted hover:bg-surface-2 hover:text-foreground",
                    )}
                  >
                    {item.label}
                  </Link>
                </li>
              ))}
              <li>
                <SignOutButton />
              </li>
            </ul>
          </nav>
        </div>
      </header>
      <div id="staff-content" tabIndex={-1} className="flex flex-1 flex-col outline-none">
        <PageShell title={title} subtitle={subtitle} back={back} width="lg">
          {children}
        </PageShell>
      </div>
    </>
  );
}
