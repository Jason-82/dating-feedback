import type { Metadata } from "next";
import { Card } from "@/components/ui";
import { LINK_TTL_DAYS, POOLING, RETENTION } from "@/lib/domain";
import { realNow } from "@/server/clock";
import { isStagingEnv, type SelfAnswerCheck } from "@/server/config";
import { listOutboxEmails, OUTBOX_PAGE_SIZE } from "@/server/email/outbox";
import { testClockState } from "@/server/staging";
import { getModelStatus } from "@/server/staging/ai/model-status";
import { testToolsOverview } from "@/server/staging/ai/overview";
import { StaffShell } from "../_components/StaffShell";
import { AiTestingLinks } from "./_components/AiTestingLinks";
import { ClockPanel } from "./_components/ClockPanel";
import { ExportLinks } from "./_components/ExportLinks";
import { ModelStatus } from "./_components/ModelStatus";
import { Outbox } from "./_components/Outbox";
import { ResetForm } from "./_components/ResetForm";
import { RunJobs } from "./_components/RunJobs";
import { requireTestStaffPage } from "./_components/ai/test-page";
import { TestNav } from "./_components/ai/TestNav";

/** Who the reports count as one person here (SELF_ANSWER_CHECK; off unless set otherwise). */
const WHO_COUNTS_AS_ONE_PERSON: Record<SelfAnswerCheck, string> = {
  off: "Here every answer counts as a different person, even when they all come from one window.",
  browser:
    "Here answers from one browser within 24 hours count as one person, and private windows open at the same time often share one browser.",
  full: "Here, as in production, answers from one browser or one network within 24 hours count as one person.",
};

/** No title outside the test environment, where this page is a plain 404. */
export function generateMetadata(): Metadata {
  return isStagingEnv() ? { title: "Test panel" } : {};
}

/**
 * The test panel (test environment only, staff only): whether the AI is answering, the way into the
 * AI testing tools and the test data download, the test clock and its jumps, running due jobs now,
 * the outbox, and a reset. Only the test environment's build has this page (it is page.staging.tsx,
 * see pageExtensions in next.config.ts), so its path is an unknown URL everywhere else; should a
 * request still get here, it is a 404 for everyone, before the staff check. The API under
 * /api/staff/test is handled the same way. Nothing here reads a chat, so opening it writes no
 * access-log row; each download does.
 */
export default async function TestPanelPage() {
  const { ctx, staff } = await requireTestStaffPage("/staff/test");
  const clock = testClockState(ctx);
  const emails = await listOutboxEmails(ctx, OUTBOX_PAGE_SIZE);
  const status = await getModelStatus(ctx, staff);
  const overview = await testToolsOverview(ctx, staff);

  return (
    <StaffShell
      current="test"
      title="Test panel"
      subtitle="Test environment only. Check the AI, grade and compare what it did, move time forward, run background jobs, read the emails, start over."
    >
      <div className="flex flex-col gap-10">
        <TestNav current="panel" />

        <section aria-labelledby="test-ai-status" className="flex flex-col gap-3">
          <h2 id="test-ai-status" className="text-lg font-semibold">
            Is the AI answering?
          </h2>
          <Card>
            <ModelStatus status={status} now={realNow(ctx.clock).toISOString()} />
          </Card>
        </section>

        <section aria-labelledby="test-ai-tools" className="flex flex-col gap-3">
          <h2 id="test-ai-tools" className="text-lg font-semibold">
            AI testing
          </h2>
          <p className="text-sm text-muted">
            See what the AI did with each answer and grade it, try other models on a chat, and keep chats as test cases to run
            again after a prompt change.
          </p>
          <AiTestingLinks overview={overview} />
          <ExportLinks parts={overview.exportParts} />
        </section>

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
            and waits while every link that could feed it was answered, so leave one unanswered.
          </p>
          <p className="text-sm text-muted">
            {WHO_COUNTS_AS_ONE_PERSON[ctx.config.selfAnswerCheck]} Answer from a window where the link&apos;s pretend requester
            isn&apos;t signed in (a private window is easiest): their own signed-in window only gets a preview, where nothing is
            saved.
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
            Jumping ahead never deletes them, however far it goes: they still go {RETENTION.transcriptDays} days (transcripts) and{" "}
            {RETENTION.paraphraseDays} days (paraphrases) of real time after the interview, as everywhere. The purge itself is
            covered by the unit tests.
          </p>
          <p className="text-sm">
            What the AI testing tools record about a chat (raw replies, dropped themes, re-runs, your notes) goes with its
            transcript. Test cases are copies you save on purpose, or chats written for testing: they stay until you delete
            them, even through Start over.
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
            Deletes every account, date, link, answer, report, safety case and email, what the AI testing tools recorded about
            them, and the staff access log, and puts the clock back on real time. Staff accounts, the taxonomy and your test cases
            stay.
          </p>
          <Card>
            <ResetForm />
          </Card>
        </section>
      </div>
    </StaffShell>
  );
}
