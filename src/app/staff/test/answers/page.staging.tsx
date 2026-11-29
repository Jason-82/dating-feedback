import type { Metadata } from "next";
import Link from "next/link";
import { isStagingEnv } from "@/server/config";
import { answerFilterOf, listAnswers } from "@/server/staging/ai/answers";
import { StaffShell } from "../../_components/StaffShell";
import { requireTestStaffPage } from "../_components/ai/test-page";
import { TestNav } from "../_components/ai/TestNav";
import { AnswerFilters, answersHref } from "./_components/AnswerFilters";
import { AnswerList } from "./_components/AnswerList";
import { GradingSummary } from "./_components/GradingSummary";

/** No title outside the test environment, where this page is a plain 404. */
export function generateMetadata(): Metadata {
  return isStagingEnv() ? { title: "Answers" } : {};
}

/**
 * Every answer to a test link, newest first (test environment only, staff only), with the grading
 * so far and filters. The list shows codes and counts only, so opening it reads no chat and writes
 * no access-log row; each answer's own page does.
 */
export default async function AnswersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { ctx, staff } = await requireTestStaffPage("/staff/test/answers");
  const query = await searchParams;
  const filter = answerFilterOf(query.filter);
  const before = typeof query.before === "string" ? query.before : null;
  const list = await listAnswers(ctx, staff, { filter, before });

  return (
    <StaffShell
      current="test"
      title="Answers"
      subtitle="Every answer to a test link, newest first: what was tapped, the chat, and what the AI made of it."
      back={{ href: "/staff/test", label: "Test panel" }}
    >
      <div className="flex flex-col gap-6">
        <TestNav current="answers" />
        <GradingSummary summary={list.summary} />
        <AnswerFilters current={filter} />
        <AnswerList answers={list.answers} now={ctx.clock.now().toISOString()} filtered={filter !== "all"} />
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          {list.next ? (
            <Link
              href={answersHref(filter, list.next)}
              prefetch={false}
              className="inline-flex min-h-11 items-center font-medium text-accent underline-offset-4 hover:underline"
            >
              Older answers →
            </Link>
          ) : null}
          {before ? (
            <Link href={answersHref(filter)} prefetch={false} className="inline-flex min-h-11 items-center text-sm text-accent underline-offset-4 hover:underline">
              Back to the newest
            </Link>
          ) : null}
        </div>
      </div>
    </StaffShell>
  );
}
