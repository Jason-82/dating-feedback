"use client";

import { Button } from "@/components/ui";

/** Something unexpected failed while loading the link (never a message about the link itself). */
export default function ResponderError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <div className="mx-auto w-full max-w-md flex-1 px-4 pt-14">
      <h1 className="text-xl font-semibold tracking-tight">Something went wrong.</h1>
      <p className="mt-2 text-muted">Please try again in a moment.</p>
      <Button className="mt-6" onClick={() => retry()}>
        Try again
      </Button>
    </div>
  );
}
