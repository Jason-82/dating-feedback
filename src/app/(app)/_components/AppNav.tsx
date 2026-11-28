"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cx } from "@/components/ui";

const NAV_ITEMS = [
  { href: "/dashboard", label: "Dashboard" },
  { href: "/dates/new", label: "Log a date" },
  { href: "/reports", label: "Reports" },
  { href: "/settings", label: "Settings" },
] as const;

type NavHref = (typeof NAV_ITEMS)[number]["href"];

/** The signed-in requester's main navigation. A client component only to know the current page. */
export function AppNav() {
  const pathname = usePathname();
  return (
    <nav aria-label="Main" className="-mx-2 overflow-x-auto">
      <ul className="flex min-w-max gap-1 px-2 pb-2">
        {NAV_ITEMS.map((item) => {
          const inSection = isInSection(item.href, pathname);
          return (
            <li key={item.href}>
              <Link
                href={item.href}
                aria-current={pathname === item.href ? "page" : undefined}
                className={cx(
                  "inline-flex min-h-11 items-center rounded-lg px-3 text-sm transition-colors",
                  inSection ? "bg-surface-2 font-medium text-foreground" : "text-muted hover:bg-surface-2 hover:text-foreground",
                )}
              >
                {item.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** A date's own pages (/dates/{id}...) sit under the dashboard; logging a new one has its own tab. */
function isInSection(href: NavHref, pathname: string): boolean {
  if (href === "/dashboard") {
    return pathname === "/dashboard" || (pathname.startsWith("/dates/") && !isInSection("/dates/new", pathname));
  }
  return pathname === href || pathname.startsWith(`${href}/`);
}
