import { Card, LinkButton, PageShell } from "@/components/ui";

/** A case or account id that doesn't exist (or isn't an id). Shown only after the staff session check. */
export default function StaffNotFound() {
  return (
    <PageShell title="Not found">
      <Card className="flex flex-col gap-4">
        <p>There&apos;s nothing here. The link may be wrong, or the account may have been deleted.</p>
        <LinkButton href="/staff" prefetch={false} variant="secondary" className="self-start">
          Back to the queue
        </LinkButton>
      </Card>
    </PageShell>
  );
}
