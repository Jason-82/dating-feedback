import type { Metadata } from "next";
import { Card } from "@/components/ui";
import { listOtherLabels } from "@/server/moderation";
import { countOf, formatDate } from "../_components/format";
import { requireStaffPage } from "../_components/staff-page";
import { StaffShell } from "../_components/StaffShell";

export const metadata: Metadata = { title: "Taxonomy review" };

/**
 * Taxonomy review (spec: "'Other' labels are reviewed monthly; any that recur become new codes").
 * Opening the list is logged. Labels and counts only: no paraphrase or anything a responder wrote.
 */
export default async function StaffTaxonomyPage() {
  const { ctx, staff } = await requireStaffPage();
  const { labels } = await listOtherLabels(ctx, staff);

  return (
    <StaffShell
      current="taxonomy"
      title="Taxonomy review"
      subtitle="Labels theme coding used when no code fit. One that recurs across responses is a candidate for a new code."
    >
      <div className="flex flex-col gap-4">
        <p className="text-sm text-muted">
          These labels never appear in reports. Opening this list is logged. Most widely recurring first.
        </p>
        {labels.length === 0 ? (
          <p className="text-muted">No &ldquo;other&rdquo; labels yet.</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {labels.map((label) => (
              <li key={label.code}>
                <Card className="flex flex-col gap-1">
                  <p className="font-medium">{label.label}</p>
                  <p className="break-all font-mono text-xs text-muted">{label.code}</p>
                  <p className="text-sm text-muted">
                    {countOf(label.count, "item")} across {countOf(label.responses, "response")} · last seen {formatDate(label.lastSeenAt)}
                  </p>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </div>
    </StaffShell>
  );
}
