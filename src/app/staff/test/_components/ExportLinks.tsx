import { buttonClasses } from "@/components/ui";
import type { TestExportPart } from "@/lib/contracts";

export const EXPORT_HINT =
  "Holds every answer and chat, what the AI sent back, the themes it kept and dropped, your grades and notes, and your test " +
  "cases with their runs. No emails, date labels or link addresses. Only share it if every answer in it was written by a tester or made up for the test set.";
export const EXPORT_LOGGED = "Each download is recorded in the staff access log.";

/**
 * "Download test data (JSON)": one file per part, answers then test cases. Plain download links,
 * never prefetching Links: each file holds chats, so each download writes the staff access log, and
 * only a download staff asked for may do that.
 */
export function ExportLinks({ parts }: { parts: readonly TestExportPart[] }) {
  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-medium">Download test data (JSON)</h3>
      <ul className="flex flex-wrap gap-2">
        {parts.map((part) => (
          <li key={`${part.kind}-${part.page}`}>
            <a href={part.href} download className={buttonClasses({ variant: "secondary" })}>
              {part.label}
            </a>
          </li>
        ))}
      </ul>
      <p className="text-sm text-muted">
        {EXPORT_HINT} {EXPORT_LOGGED}
      </p>
    </div>
  );
}
