import { LinkButton, PageShell } from "@/components/ui";

/**
 * A report that isn't one of the requester's (someone else's reads the same). Styled with classes
 * only: Next's built-in 404 UI uses inline styles, which the CSP blocks.
 */
export default function ReportNotFound() {
  return (
    <PageShell title="This report isn't here">
      <div className="flex flex-col gap-4">
        <p className="text-muted">The link you followed may be out of date.</p>
        <LinkButton href="/reports" className="self-start">
          Go to your reports
        </LinkButton>
      </div>
    </PageShell>
  );
}
