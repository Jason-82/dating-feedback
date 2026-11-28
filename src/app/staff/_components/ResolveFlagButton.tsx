"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui";
import { ApiError } from "@/lib/api-client";
import { consoleApi } from "./console-api";
import { errorMessage } from "./format";

/** Takes the account out of review for one rule. A later rule hit opens a new flag. */
export function ResolveFlagButton({ flagId }: { flagId: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function resolve() {
    setPending(true);
    setError(null);
    try {
      await consoleApi(`/api/admin/flags/${flagId}/resolve`, { method: "POST" });
      router.refresh();
    } catch (caught) {
      // Someone else resolved it first: show the current state rather than an error.
      if (caught instanceof ApiError && caught.status === 409) router.refresh();
      else setError(errorMessage(caught));
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col items-start gap-1">
      <Button variant="secondary" loading={pending} onClick={resolve}>
        Mark reviewed
      </Button>
      {error ? (
        <p role="alert" className="text-sm text-negative">
          {error}
        </p>
      ) : null}
    </div>
  );
}
