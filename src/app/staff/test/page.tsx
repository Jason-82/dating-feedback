import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Card } from "@/components/ui";
import { LINK_TTL_DAYS, POOLING, RETENTION } from "@/lib/domain";
import { isStaging, isStagingEnv } from "@/server/config";
import { getAppContext } from "@/server/context";
import { listOutboxEmails, OUTBOX_PAGE_SIZE } from "@/server/email/outbox";
import { testClockState } from "@/server/staging";
import { requireStaffPage } from "../_components/staff-page";
import { StaffShell } from "../_components/StaffShell";
import { ClockPanel } from "./_components/ClockPanel";
import { Outbox } from "./_components/Outbox";
import { ResetForm } from "./_components/ResetForm";
import { RunJobs } from "./_components/RunJobs";

/** No title outside the test environment, where this page is a plain 404. */
export function generateMetadata(): Metadata {
  return isStagingEnv() ? { title: "Test panel" } : {};
}

/**
 * The test panel (test environment only, staff only): the test clock and its jumps, running due
 * jobs now, the outbox, and a reset. Anywhere else it is the app's 404 for everyone, before the
 * staff check, as if it didn't exist; the API under /api/staff/test answers the same way.
 */
export default async function TestPanelPage() {
  if (!isStaging((await getAppContext()).config)) notFound();
  const { ctx } = await requireStaffPage();
  const clock = testClockState(ctx);
  const emails = await listOutboxEmails(ctx, OUTBOX_PAGE_SIZE);

  return (
    <StaffShell current="test" title="Test panel" subtitle="Test environment only. Move time forward, run background jobs, read the emails, start over.">
      <div className="flex flex-col gap-10">
        <section aria-labelledby="test-time" className="flex flex-col gap-3">
          <h2 id="test-time" className="text-lg font-semibold">
            Test time
          </h2>
          <Card>
            <ClockPanel clock={clock} />
          </Card>
          <p className="text-sm text-muted">
            Everything follows this clock: links expire after {LINK_TTL_DAYS} days, reminders and reports go out, sessions and
            sign-in links expire. A report needs at least {POOLING.minResponsesPerReport} people answering{" "}
            {POOLING.minRequestsPerReport} different links, each finished at least {POOLING.minAgeDays} days before the release,
            and waits while every link that could feed it was answered, so leave one unanswered. Here each private window counts
            as one person.
          </p>
        </section>

        <section aria-labelledby="test-jobs" className="flex flex-col gap-3">
          <h2 id="test-jobs" className="text-lg font-semibold">
            Background jobs
          </h2>
          <p className="text-sm text-muted">They run every minute anyway, and after every jump. This runs whatever is due right now.</p>
          <RunJobs />
        </section>

        <section aria-labelledby="test-retention" className="flex flex-col gap-3">
          <h2 id="test-retention" className="text-lg font-semibold">
            Transcripts and paraphrases
          </h2>
          <p className="text-sm">
            Jumping ahead never deletes them, so you can review them with the inspection tools. They still go{" "}
            {RETENTION.transcriptDays} days (transcripts) and {RETENTION.paraphraseDays} days (paraphrases) of real time after the
            interview, as everywhere. The purge itself is covered by the unit tests.
          </p>
        </section>

        <section aria-labelledby="test-outbox" className="flex flex-col gap-3">
          <h2 id="test-outbox" className="text-lg font-semibold">
            Outbox
          </h2>
          <p className="text-sm text-muted">Emails are kept here instead of being sent. Newest first, in test time.</p>
          <Outbox emails={emails} appUrl={ctx.config.appUrl} pageSize={OUTBOX_PAGE_SIZE} />
        </section>

        <section aria-labelledby="test-reset" className="flex flex-col gap-3">
          <h2 id="test-reset" className="text-lg font-semibold">
            Start over
          </h2>
          <p className="text-sm text-muted">
            Deletes every account, date, link, answer, report, safety case and email, and puts the clock back on real time. Staff
            accounts and the taxonomy stay.
          </p>
          <Card>
            <ResetForm />
          </Card>
        </section>
      </div>
    </StaffShell>
  );
}
