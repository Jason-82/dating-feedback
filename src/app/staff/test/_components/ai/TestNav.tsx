import Link from "next/link";
import { cx } from "@/components/ui";

export type TestNavSection = "panel" | "answers" | "cases";

const ITEMS: { section: TestNavSection; href: string; label: string }[] = [
  { section: "panel", href: "/staff/test", label: "Test panel" },
  { section: "answers", href: "/staff/test/answers", label: "Answers" },
  { section: "cases", href: "/staff/test/cases", label: "Test cases" },
];

/**
 * The test environment's own sections: Test panel · Answers · Test cases. Links never prefetch:
 * opening some of these pages writes the staff access log, which must record only pages staff opened.
 */
export function TestNav({ current }: { current: TestNavSection | null }) {
  return (
    <nav aria-label="Test environment">
      <ul className="flex flex-wrap gap-1">
        {ITEMS.map((item) => (
          <li key={item.section}>
            <Link
              href={item.href}
              prefetch={false}
              aria-current={item.section === current ? "page" : undefined}
              className={cx(
                "inline-flex min-h-11 items-center rounded-xl border px-3 text-sm",
                item.section === current
                  ? "border-accent bg-accent-soft font-medium text-foreground"
                  : "border-line bg-surface text-muted hover:bg-surface-2 hover:text-foreground",
              )}
            >
              {item.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
