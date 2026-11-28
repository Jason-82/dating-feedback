import { LinkButton, PageShell } from "@/components/ui";

/**
 * A date that isn't in the requester's log: deleted, mistyped, or someone else's (which reads the
 * same, so it says nothing about other accounts). Styled with classes only: Next's built-in 404 UI
 * uses inline styles, which the CSP blocks.
 */
export default function DateNotFound() {
  return (
    <PageShell title="This date isn't in your log">
      <div className="flex flex-col gap-4">
        <p className="text-muted">It may have been deleted, or the link you followed is out of date.</p>
        <LinkButton href="/dashboard" className="self-start">
          Go to your dashboard
        </LinkButton>
      </div>
    </PageShell>
  );
}
