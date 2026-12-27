import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Card } from "@/components/ui";
import type { TestCaseDetail } from "@/lib/contracts";
import type { StaffRow } from "@/server/auth";
import { isStagingEnv } from "@/server/config";
import type { AppContext } from "@/server/context";
import { isAppError } from "@/server/errors";
import { activeTestRunId } from "@/server/staging/ai/test-case-runs";
import { getTestCase } from "@/server/staging/ai/test-cases";
import { formatDate } from "../../../_components/format";
import { idOrNotFound } from "../../../_components/staff-page";
import { StaffShell } from "../../../_components/StaffShell";
import { POLARITY_WORDS, STAGE_WORDS, themeText } from "../../_components/ai/plain-words";
import { requireTestStaffPage } from "../../_components/ai/test-page";
import { TestNav } from "../../_components/ai/TestNav";
import { ChatLines } from "../../answers/[responseId]/_components/ChatLines";
import { caseOriginText } from "../_components/CaseList";
import { RunForm } from "../_components/RunForm";
import { CaseResults } from "./_components/CaseResults";
import { DeleteCase } from "./_components/DeleteCase";
import { ExpectedEditor } from "./_components/ExpectedEditor";

/** No title outside the test environment, where this page is a plain 404. */
export function generateMetadata(): Metadata {
  return isStagingEnv() ? { title: "Test case" } : {};
}

/**
 * One test case (test environment only, staff only): what it expects (editable), its notes, a run of
 * it on its own, its results with what the AI sent back, a saved answer's own run, and the chat.
 * Opening it reads the chat, so it writes the staff access log first.
 */
export default async function TestCasePage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  const { ctx, staff } = await requireTestStaffPage(`/staff/test/cases/${caseId}`);
  const id = idOrNotFound(caseId);
  const detail = await loadCase(ctx, staff, id);
  const activeRunId = await activeTestRunId(ctx, staff);

  return (
    <StaffShell current="test" title={detail.title} subtitle={caseOriginText(detail)} back={{ href: "/staff/test/cases", label: "Test cases" }}>
      <div className="flex flex-col gap-8">
        <TestNav current="cases" />

        <section aria-labelledby="case-expected" className="flex flex-col gap-3">
          <h2 id="case-expected" className="text-lg font-semibold">
            The case
          </h2>
          {detail.sourceFile === null ? null : <WrittenCaseNotes sourceFile={detail.sourceFile} mustNotAppear={detail.mustNotAppear} />}
          <Card>
            <ExpectedEditor caseId={detail.id} title={detail.title} notes={detail.notes} expected={detail.expected} />
          </Card>
        </section>

        <section aria-labelledby="case-run" className="flex flex-col gap-3">
          <h2 id="case-run" className="text-lg font-semibold">
            Run this case
          </h2>
          <Card>
            <RunForm
              models={detail.models}
              estimates={detail.estimates}
              caseId={detail.id}
              caseCount={1}
              activeRunId={activeRunId}
              initial={{ model: ctx.config.llm.extractionModel, effort: ctx.config.llm.extractionEffort }}
            />
          </Card>
        </section>

        <section aria-labelledby="case-results" className="flex flex-col gap-3">
          <h2 id="case-results" className="text-lg font-semibold">
            Results
          </h2>
          <CaseResults
            results={detail.results}
            original={detail.origin === "saved_answer" ? detail.original : undefined}
            limits={detail.limits}
            models={detail.models}
          />
        </section>

        <section aria-labelledby="case-chat" className="flex flex-col gap-3">
          <h2 id="case-chat" className="text-lg font-semibold">
            The chat
          </h2>
          <Responder detail={detail} />
          {detail.origin === "saved_answer" ? <Quick quick={detail.quick} /> : null}
          {detail.lines.length > 0 ? (
            <ChatLines lines={detail.lines} limits={detail.limits} />
          ) : (
            <p className="text-sm text-muted">The chat couldn&apos;t be read.</p>
          )}
        </section>

        <section aria-labelledby="case-delete" className="flex flex-col gap-3">
          <h2 id="case-delete" className="text-lg font-semibold">
            Delete
          </h2>
          <DeleteCase caseId={detail.id} title={detail.title} resultCount={detail.results.length} />
        </section>
      </div>
    </StaffShell>
  );
}

async function loadCase(ctx: AppContext, staff: StaffRow, caseId: string): Promise<TestCaseDetail> {
  try {
    return await getTestCase(ctx, staff, caseId);
  } catch (error) {
    if (isAppError(error) && error.code === "not_found") notFound();
    throw error;
  }
}

/** What only a written chat has: its file, which wins over changes made here, and the words its summaries mustn't hold. */
function WrittenCaseNotes({ sourceFile, mustNotAppear }: Pick<TestCaseDetail, "mustNotAppear"> & { sourceFile: string }) {
  return (
    <div className="flex flex-col gap-2 text-sm">
      <p className="text-muted">{`Loading ${sourceFile} again replaces whatever you change here, so have the file changed too.`}</p>
      <p>{mustNotAppearText(mustNotAppear)}</p>
    </div>
  );
}

function mustNotAppearText(phrases: TestCaseDetail["mustNotAppear"]): string {
  if (phrases === null) return "The names, places and quotes to keep out of the AI's summaries couldn't be read.";
  return `To keep out of the AI's summaries: ${phrases.map((phrase) => `“${phrase}”`).join(", ")}.`;
}

/** Whose link it was, as extraction is told: the first name only so the scrubber can take it out. */
function Responder({ detail }: { detail: TestCaseDetail }) {
  const { requesterFirstName, pronoun, dateOfDate } = detail.responder;
  const parts = [
    requesterFirstName ? `The requester's first name: ${requesterFirstName} (the app takes it out of the AI's summaries)` : "No first name on file",
    pronoun ? `pronoun ${pronoun}` : null,
    dateOfDate ? `date on ${formatDate(`${dateOfDate}T12:00:00.000Z`)}` : null,
    detail.context === "ended_after_dates" ? "a few dates, then it ended" : "one date, no second date",
  ].filter((part): part is string => part !== null);
  return <p className="text-sm text-muted">{`${parts.join(" · ")}.`}</p>;
}

function Quick({ quick }: { quick: TestCaseDetail["quick"] }) {
  if (!quick) return <p className="text-sm text-muted">They didn&apos;t use the quick option.</p>;
  const taps = [
    ...quick.worked.map((tap) => `${POLARITY_WORDS.positive}: ${themeText(tap)}`),
    ...quick.didntWork.map((tap) => `${POLARITY_WORDS.negative}: ${themeText(tap)}`),
  ];
  return (
    <div className="flex flex-col gap-1 text-sm">
      <p className="font-medium">What they tapped</p>
      <ul className="list-disc pl-5">
        {taps.map((tap) => (
          <li key={tap}>{tap}</li>
        ))}
      </ul>
      {quick.stage ? <p className="text-muted">{`When: ${STAGE_WORDS[quick.stage]}`}</p> : null}
    </div>
  );
}
