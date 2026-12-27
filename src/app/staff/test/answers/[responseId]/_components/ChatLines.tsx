"use client";

import { cx } from "@/components/ui";
import type { TestChatLine, TestCost, TestExtractionLimits, TestTurnAttemptView } from "@/lib/contracts";
import { Badge } from "../../../../_components/Badge";
import { COST_HINT, formatDollars, formatLatency, plural } from "../../../_components/ai/format";
import { LINE_SOURCE_LABELS, LINE_WHY_TEXT, REJECTED_REPLIES_HEADING, REJECTED_REPLY_TEXT, turnAttemptText } from "../../../_components/ai/plain-words";
import { useOptionalGrade } from "./GradeProvider";

/**
 * A chat as the testing tools show it: each line in a bubble, every interviewer line tagged AI,
 * Script or Fixed text with why, its model attempts, and what the AI wanted to ask instead when the
 * server didn't use its reply (lead decision D-B). Inside the answer page's grading, each question
 * gets a "Bad question" toggle; anywhere else (a test case) it is read-only. Everything the
 * responder and the model wrote renders as text only.
 */
export function ChatLines({
  lines,
  limits,
  cost = null,
}: {
  lines: readonly TestChatLine[];
  limits: Pick<TestExtractionLimits, "interviewTimeoutSeconds">;
  /** What the AI's questions cost, for the footer; left out, there is none. */
  cost?: TestCost | null;
}) {
  const grade = useOptionalGrade();
  const questions = lines.filter((line) => line.role === "interviewer" && line.kind === "question");
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted">{questionCountText(questions)}</p>
      <ol className="flex flex-col gap-3">
        {lines.map((line) => (
          <li key={line.index} className={cx("flex flex-col gap-1", line.role === "responder" ? "items-end" : "items-start")}>
            {line.role === "responder" ? (
              <ResponderLine line={line} />
            ) : (
              <InterviewerLine
                line={line}
                limits={limits}
                bad={grade ? grade.draft.badQuestions.includes(line.index) : line.markedBad}
                onToggleBad={grade?.editable && line.canFlagBadQuestion ? () => grade.toggleBadQuestion(line.index) : null}
              />
            )}
          </li>
        ))}
      </ol>
      {cost && lines.some((line) => line.attempts.length > 0) ? (
        <p className="text-sm text-muted" title={COST_HINT}>
          {cost.usd === null
            ? "What this chat's AI questions cost isn't known: the model reported no token counts, or has no list price here."
            : `AI questions in this chat cost about ${formatDollars(cost.usd)} (estimated).`}
        </p>
      ) : null}
    </div>
  );
}

/** "8 questions: 6 by the AI, 2 from the script", or just "8 questions" in a chat written for the test set. */
function questionCountText(questions: readonly TestChatLine[]): string {
  if (questions.length === 0) return "No questions yet.";
  const count = plural(questions.length, "question");
  if (questions.some((line) => line.source === "written")) return count;
  const byAi = questions.filter((line) => line.source === "ai").length;
  return `${count}: ${byAi} by the AI, ${questions.length - byAi} from the script`;
}

function ResponderLine({ line }: { line: TestChatLine }) {
  return (
    <>
      <p className="text-xs text-muted">{line.kind === "command" ? "They ended the chat" : "Responder"}</p>
      <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-accent-soft px-4 py-2">{line.text}</p>
    </>
  );
}

function InterviewerLine({
  line,
  limits,
  bad,
  onToggleBad,
}: {
  line: TestChatLine;
  limits: Pick<TestExtractionLimits, "interviewTimeoutSeconds">;
  bad: boolean;
  onToggleBad: (() => void) | null;
}) {
  return (
    <div className="flex w-full max-w-[92%] flex-col gap-2 rounded-2xl rounded-bl-sm border border-line bg-surface px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={line.source === "script" ? "warning" : "neutral"}>{LINE_SOURCE_LABELS[line.source]}</Badge>
        {line.topic !== null ? <Badge>{`Topic ${line.topic}${line.isProbe ? " · follow-up" : ""}`}</Badge> : null}
        {bad && !onToggleBad ? <Badge tone="negative">Bad question</Badge> : null}
      </div>
      <p className="whitespace-pre-wrap break-words">{line.text}</p>
      {line.why ? <p className="text-sm text-muted">{LINE_WHY_TEXT[line.why]}</p> : null}
      {line.rejected.length > 0 ? (
        <div className="flex flex-col gap-2 rounded-xl bg-surface-2 px-3 py-2 text-sm">
          <p className="font-medium">{REJECTED_REPLIES_HEADING}</p>
          <ul className="flex flex-col gap-2">
            {line.rejected.map((reply, position) => (
              <li key={position} className="flex flex-col gap-0.5">
                <p className="whitespace-pre-wrap break-words">{reply.text}</p>
                <p className="text-muted">{`Not used: ${REJECTED_REPLY_TEXT[reply.reason]}.`}</p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {line.attempts.length > 0 ? (
        <details className="text-sm">
          <summary className="flex min-h-11 cursor-pointer items-center text-muted">{plural(line.attempts.length, "model try", "model tries")}</summary>
          <ol className="flex flex-col gap-1 pb-1">
            {line.attempts.map((attempt, position) => (
              <li key={position}>{attemptLine(attempt, position, limits)}</li>
            ))}
          </ol>
        </details>
      ) : null}
      {onToggleBad ? (
        <button
          type="button"
          aria-pressed={bad}
          onClick={onToggleBad}
          className={cx(
            "min-h-11 self-start rounded-full border px-4 text-sm",
            bad ? "border-negative bg-negative-soft" : "border-line bg-surface hover:bg-surface-2",
          )}
        >
          Bad question
        </button>
      ) : null}
    </div>
  );
}

/** "Try 1: it asked more than one question · <model label> · 1.9 s". */
function attemptLine(attempt: TestTurnAttemptView, position: number, limits: Pick<TestExtractionLimits, "interviewTimeoutSeconds">): string {
  const parts = [`Try ${position + 1}: ${turnAttemptText(attempt, limits)}`];
  if (attempt.modelLabel) parts.push(attempt.modelLabel);
  parts.push(formatLatency(attempt.latencyMs));
  return parts.join(" · ");
}
