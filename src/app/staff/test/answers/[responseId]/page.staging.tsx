import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { Card } from "@/components/ui";
import type { TestAttemptView } from "@/lib/contracts";
import type { StaffRow } from "@/server/auth";
import { isStagingEnv } from "@/server/config";
import type { AppContext } from "@/server/context";
import { isAppError } from "@/server/errors";
import { EXTRACTION_ATTEMPTS, EXTRACTION_VERSION } from "@/server/extraction/extract";
import { getAnswerDetail, type AnswerDetail } from "@/server/staging/ai/answers";
import { formatDate } from "../../../_components/format";
import { idOrNotFound } from "../../../_components/staff-page";
import { StaffShell } from "../../../_components/StaffShell";
import { RunJobs } from "../../_components/RunJobs";
import { COST_HINT, formatClockTime, formatCost, formatLatency, plural } from "../../_components/ai/format";
import {
  configProblemText,
  EFFORT_LABELS,
  POLARITY_WORDS,
  SKIP_REASON_TEXT,
  STAGE_WORDS,
  themeText,
  WAITING_TEXT,
} from "../../_components/ai/plain-words";
import { requireTestStaffPage } from "../../_components/ai/test-page";
import { TestNav } from "../../_components/ai/TestNav";
import { AnswerHeader, answerTitle } from "./_components/AnswerHeader";
import { AttemptsSection } from "./_components/AttemptsSection";
import { ChatLines } from "./_components/ChatLines";
import { DroppedItems } from "./_components/DroppedItems";
import { ExperimentsPanel } from "./_components/ExperimentsPanel";
import { GradeProvider } from "./_components/GradeProvider";
import { MissedItems } from "./_components/MissedItems";
import { ThemesReview } from "./_components/ThemesReview";
import { VerdictControls } from "./_components/VerdictControls";

/** No title outside the test environment, where this page is a plain 404. */
export function generateMetadata(): Metadata {
  return isStagingEnv() ? { title: "Answer" } : {};
}

/**
 * One answer to a test link, in full (test environment only, staff only): what was tapped, the chat
 * with whose words each line is and why, what the AI pulled out and how, the founder's grading
 * (saved as it changes), and re-runs on other models beside the original. Opening it writes the
 * staff access log before anything of the chat is read.
 */
export default async function AnswerPage({ params }: { params: Promise<{ responseId: string }> }) {
  const { responseId } = await params;
  const { ctx, staff } = await requireTestStaffPage(`/staff/test/answers/${responseId}`);
  const detail = await loadDetail(ctx, staff, idOrNotFound(responseId));
  const now = ctx.clock.now().toISOString();
  const { chat, extraction } = detail;
  // Only an ended chat can be graded.
  const ended = chat !== null && chat.endedAt !== null;
  const latestRun = detail.originalRun?.attempts ?? [];
  const usable = lastUsable(latestRun);

  return (
    <StaffShell current="test" title={answerTitle(detail.row)} back={{ href: "/staff/test/answers", label: "Answers" }}>
      <div className="flex flex-col gap-10">
        <TestNav current="answers" />
        <AnswerHeader detail={detail} now={now} />

        <GradeProvider
          responseId={detail.row.responseId}
          initial={detail.grade}
          editable={ended}
          notesAllowed={detail.row.transcript === "present"}
        >
          {/*
            Wider than the page's column on large screens, centred on it, so the chat and the grading sit
            side by side. Margins rather than a transform: a transform would pin the save-error bar to
            this box instead of the screen.
          */}
          <div className="flex flex-col gap-10 lg:ml-[calc(50%_-_min(36rem,calc(50vw_-_1.5rem)))] lg:grid lg:w-[min(72rem,calc(100vw_-_3rem))] lg:grid-cols-2 lg:items-start lg:gap-8">
            <div className="flex min-w-0 flex-col gap-10">
              <Section id="tapped" title="What they tapped">
                <QuickTaps quick={detail.quick} />
              </Section>
              <Section id="chat" title="The chat">
                <Chat detail={detail} />
              </Section>
            </div>
            <Section id="pulled-out" title="What the AI pulled out">
              {extraction ? (
                <div className="flex flex-col gap-6">
                  <ExtractionStatus detail={detail} usable={usable} now={now} />
                  {extraction.status === "pending" || extraction.status === "queued" ? null : (
                    <SubSection title="Kept themes">
                      <ThemesReview stored={extraction.stored} limits={detail.limits} />
                    </SubSection>
                  )}
                  {usable || (extraction.status === "done" && !extraction.attemptsRecorded && detail.row.transcript === "present") ? (
                    <SubSection title="Dropped themes">
                      <DroppedItems dropped={usable?.dropped ?? null} limits={detail.limits} />
                    </SubSection>
                  ) : null}
                  {ended ? <MissedItems /> : null}
                  <VerdictControls nextToGrade={detail.nextToGrade} lockedText={ended ? null : "Grade the chat once it has ended."} />
                </div>
              ) : (
                <div className="flex flex-col gap-4">
                  <p className="text-sm text-muted">No chat, so the AI had nothing to read.</p>
                  <VerdictControls nextToGrade={detail.nextToGrade} lockedText={null} />
                </div>
              )}
            </Section>
          </div>
        </GradeProvider>

        {chat ? (
          <Section id="how" title="How the AI got there">
            {extraction && extraction.attempts.length > 0 ? (
              <AttemptsSection attempts={extraction.attempts} limits={detail.limits} models={detail.models} extractionVersion={EXTRACTION_VERSION} />
            ) : (
              <p className="text-sm text-muted">{noAttemptsText(detail)}</p>
            )}
          </Section>
        ) : null}

        {chat ? (
          <Section id="try-another-model" title="Try another model">
            <ExperimentsPanel
              responseId={detail.row.responseId}
              canRerun={detail.canRerun}
              blockedReason={rerunBlockedText(detail)}
              models={detail.models}
              estimates={detail.estimates}
              experiments={detail.experiments}
              original={
                usable || extraction?.status === "done"
                  ? {
                      label: usable ? `${usable.modelLabel} · ${EFFORT_LABELS[usable.effort]}` : "as stored",
                      usable,
                      cost: detail.originalRun?.cost ?? null,
                      latencyMs: detail.originalRun?.latencyMs ?? null,
                      model: usable?.model ?? null,
                      effort: usable?.effort ?? null,
                    }
                  : null
              }
              originalVsGrade={detail.originalVsGrade}
              limits={detail.limits}
            />
          </Section>
        ) : null}
      </div>
    </StaffShell>
  );
}

async function loadDetail(ctx: AppContext, staff: StaffRow, responseId: string): Promise<AnswerDetail> {
  try {
    return await getAnswerDetail(ctx, staff, responseId);
  } catch (error) {
    if (isAppError(error) && error.code === "not_found") notFound();
    throw error;
  }
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="flex min-w-0 scroll-mt-4 flex-col gap-4">
      <h2 id={`${id}-title`} className="text-lg font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

function SubSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <h3 className="font-medium">{title}</h3>
      {children}
    </div>
  );
}

/** The quick option's taps: straight in as themes, no AI. */
function QuickTaps({ quick }: { quick: AnswerDetail["quick"] }) {
  if (!quick) return <p className="text-sm text-muted">They didn&apos;t use the quick option.</p>;
  const taps = [
    ...quick.worked.map((tap) => ({ ...tap, polarity: "positive" as const })),
    ...quick.didntWork.map((tap) => ({ ...tap, polarity: "negative" as const })),
  ];
  return (
    <Card className="flex flex-col gap-2">
      {taps.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {taps.map((tap) => (
            <li key={`${tap.code}|${tap.polarity}`}>{`${POLARITY_WORDS[tap.polarity]}: ${themeText(tap)}`}</li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted">No taps kept.</p>
      )}
      <p className="text-sm">{quick.stage ? `When: ${STAGE_WORDS[quick.stage]}` : "When: not said"}</p>
      <p className="text-sm text-muted">Taps go straight in as themes; no AI is involved.</p>
    </Card>
  );
}

function Chat({ detail }: { detail: AnswerDetail }) {
  const { chat, row } = detail;
  if (!chat) return <p className="text-sm text-muted">No chat: they used the quick option only.</p>;
  if (!chat.lines) {
    if (row.transcript === "present") return <p className="text-sm text-muted">This chat&apos;s transcript couldn&apos;t be decrypted.</p>;
    return (
      <p className="text-sm text-muted">
        {chat.transcriptDeletedAt ? `The chat was deleted on ${formatDate(chat.transcriptDeletedAt)}; only its themes are left.` : "The chat was deleted; only its themes are left."}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {chat.endedAt === null ? <p className="text-sm font-medium">Chat in progress.</p> : null}
      <ChatLines lines={chat.lines} limits={detail.limits} cost={chat.cost} />
    </div>
  );
}

/**
 * Where extraction stands: done (with the attempt that was used), waiting and why, failed, or why it
 * was skipped. The safety line says what a reading of the chat found, so a chat that was never read
 * (a second device's, say) gets none.
 */
function ExtractionStatus({ detail, usable, now }: { detail: AnswerDetail; usable: TestAttemptView | null; now: string }) {
  const extraction = detail.extraction!;
  return (
    <div className="flex flex-col gap-2 text-sm">
      <StatusLine detail={detail} usable={usable} now={now} />
      {extraction.status === "done" && detail.turningPointStage ? (
        <p>{`Where their interest changed: ${STAGE_WORDS[detail.turningPointStage].toLowerCase()}.`}</p>
      ) : null}
      {extraction.safetyFlag ? (
        <p>Flagged a safety concern: nothing from this chat reaches a report; it went to moderation.</p>
      ) : extraction.status === "done" ? (
        <p>No safety concern flagged.</p>
      ) : null}
    </div>
  );
}

function StatusLine({ detail, usable, now }: { detail: AnswerDetail; usable: TestAttemptView | null; now: string }) {
  const extraction = detail.extraction!;
  switch (extraction.status) {
    case "pending":
      return <p>{detail.chat?.endedAt === null ? "The chat is still going: its themes are read once it ends." : "Not read yet."}</p>;
    case "queued":
      return <Waiting detail={detail} now={now} />;
    case "done": {
      const kept = `Done: ${plural(extraction.stored.length, "theme")} kept`;
      if (!usable) return <p>{`${kept}.`}</p>;
      return (
        <p title={COST_HINT}>
          {`${kept}, ${usable.dropped?.length ?? 0} dropped. Attempt ${usable.attempt} of ${EXTRACTION_ATTEMPTS} · ${usable.modelLabel} · ` +
            `${EFFORT_LABELS[usable.effort]} · ${formatLatency(usable.latencyMs)} · ${formatCost(usable.cost)}`}
        </p>
      );
    }
    case "failed":
      return <p>No usable reply after every try; the answer still counts through its taps, if it has any.</p>;
    case "skipped":
      return <p>{extraction.skipReason ? SKIP_REASON_TEXT[extraction.skipReason] : "Not read: there was nothing in it to code."}</p>;
  }
}

function Waiting({ detail, now }: { detail: AnswerDetail; now: string }) {
  const waiting = detail.extraction!.waiting;
  if (!waiting) return <p>Reading the chat now…</p>;
  const until = formatClockTime(waiting.until);
  switch (waiting.because) {
    case "over_budget":
      return <p>{`${WAITING_TEXT.over_budget} It tries again at ${until} (test time).`}</p>;
    case "config_error":
      return (
        <p>
          {`Waiting until ${until} (test time): ${configProblemText(waiting.configProblem, modelOf(detail))} ` +
            "It tries again every hour until the chat is deleted."}
        </p>
      );
    case "next_run":
      return new Date(waiting.until).getTime() <= new Date(now).getTime() ? (
        <div className="flex flex-col gap-2">
          <p>Waiting for the next background run (within a minute).</p>
          <RunJobs />
        </div>
      ) : (
        <p>{`Waiting to try again at ${until} (test time).`}</p>
      );
  }
}

/** The model the app's latest extraction attempt asked, for a config problem's sentence. */
function modelOf(detail: AnswerDetail): string | null {
  return detail.originalRun?.attempts.at(-1)?.modelLabel ?? null;
}

function noAttemptsText(detail: AnswerDetail): string {
  if (detail.row.transcript === "deleted") return "Deleted with the chat: what the AI sent back goes with the transcript.";
  const status = detail.extraction?.status;
  if (status === "pending" || status === "queued") return "Nothing yet: the chat hasn't been read.";
  if (status === "skipped") return "The chat wasn't read, so the AI wasn't asked.";
  return "Not recorded (this chat was read before the testing tools existed).";
}

function rerunBlockedText(detail: AnswerDetail): string | null {
  if (detail.canRerun) return null;
  if (detail.chat?.endedAt === null) return "This chat can be re-run once it has ended.";
  if (detail.row.transcript === "deleted") return "This chat's transcript is gone, so it can't be re-run. Save chats you want to keep as test cases.";
  return "This chat's transcript couldn't be read, so it can't be re-run.";
}

function lastUsable(run: readonly TestAttemptView[]): TestAttemptView | null {
  return [...run].reverse().find((attempt) => attempt.outcome === "usable") ?? null;
}
