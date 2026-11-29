"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button, Notice } from "@/components/ui";
import { consoleApi } from "../../../../_components/console-api";
import { errorMessage } from "../../../../_components/format";
import { plural } from "../../../_components/ai/format";

/** Deletes a case for good, after asking: its saved chat and results go with it. */
export function DeleteCase({ caseId, title, resultCount }: { caseId: string; title: string; resultCount: number }) {
  const router = useRouter();
  const [asking, setAsking] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    setPending(true);
    setError(null);
    try {
      await consoleApi<void>(`/api/staff/test/cases/${caseId}`, { method: "DELETE" });
      router.push("/staff/test/cases");
    } catch (caught) {
      setError(errorMessage(caught));
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {asking ? (
        <div className="flex flex-col gap-3 rounded-xl border border-negative p-3">
          <p className="text-sm font-medium">{`Delete '${title}' and its ${plural(resultCount, "result")}? The saved chat goes for good.`}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="danger" loading={pending} onClick={() => void remove()}>
              Delete it
            </Button>
            <Button variant="ghost" disabled={pending} onClick={() => setAsking(false)}>
              Keep it
            </Button>
          </div>
        </div>
      ) : (
        <Button variant="secondary" className="self-start" onClick={() => setAsking(true)}>
          Delete this test case
        </Button>
      )}
      <div aria-live="polite">{error ? <Notice tone="error">{error}</Notice> : null}</div>
    </div>
  );
}
