import Link from "next/link";
import { cx } from "@/components/ui";
import type { AnswerFilter } from "@/server/staging/ai/answers";

const FILTERS: { filter: AnswerFilter; label: string }[] = [
  { filter: "all", label: "All" },
  { filter: "chats", label: "With a chat" },
  { filter: "to_grade", label: "To grade" },
  { filter: "needs_look", label: "Needs a look" },
];

/** The list's filters, as links (each starts from the newest answer): All · With a chat · To grade · Needs a look. */
export function AnswerFilters({ current }: { current: AnswerFilter }) {
  return (
    <nav aria-label="Filter the answers">
      <ul className="flex flex-wrap gap-2">
        {FILTERS.map(({ filter, label }) => (
          <li key={filter}>
            <Link
              href={answersHref(filter)}
              prefetch={false}
              aria-current={filter === current ? "page" : undefined}
              className={cx(
                "inline-flex min-h-11 items-center rounded-full border px-4 text-sm",
                filter === current ? "border-accent bg-accent font-medium text-accent-foreground" : "border-line bg-surface hover:bg-surface-2",
              )}
            >
              {label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** The list's own address for a filter, and a page of it. */
export function answersHref(filter: AnswerFilter, before?: string): string {
  const query = new URLSearchParams();
  if (filter !== "all") query.set("filter", filter);
  if (before) query.set("before", before);
  const search = query.toString();
  return search ? `/staff/test/answers?${search}` : "/staff/test/answers";
}
