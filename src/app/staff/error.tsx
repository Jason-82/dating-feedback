"use client";

import { Button, Card, LinkButton, PageShell } from "@/components/ui";

/**
 * Console pages that fail to load. Shows no error text: in production a server error arrives here
 * as a generic message anyway, and nothing from a case may end up on screen through an error.
 */
export default function StaffError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <PageShell title="Something went wrong">
      <Card className="flex flex-col gap-4">
        <p>This page couldn&apos;t load. Try again, or go back to the queue.</p>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => retry()}>Try again</Button>
          <LinkButton href="/staff" prefetch={false} variant="secondary">
            Back to the queue
          </LinkButton>
        </div>
      </Card>
    </PageShell>
  );
}
