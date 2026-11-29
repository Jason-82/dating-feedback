"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button, Notice } from "@/components/ui";
import type { TestJobsResponse } from "@/lib/contracts";
import { consoleApi } from "../../_components/console-api";
import { errorMessage } from "../../_components/format";
import { describeRun } from "./describe";

/** "Run background jobs now": what the minute's cron tick would do, repeated until nothing is due. */
export function RunJobs() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [summary, setSummary] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setPending(true);
    setError(null);
    setSummary([]);
    try {
      const { ran } = await consoleApi<TestJobsResponse>("/api/staff/test/jobs", { method: "POST", body: {} });
      setSummary(describeRun(ran));
      router.refresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <Button variant="secondary" loading={pending} onClick={() => void run()} className="self-start">
        Run background jobs now
      </Button>
      <div aria-live="polite" className="flex flex-col gap-1 text-sm">
        {summary.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
    </div>
  );
}
