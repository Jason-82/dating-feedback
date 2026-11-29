import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { StaffRow } from "@/server/auth";
import { isStagingEnv } from "@/server/config";
import type { AppContext } from "@/server/context";
import { isAppError } from "@/server/errors";
import { prepareSaveCase, type SaveCasePrefill } from "@/server/staging/ai/test-cases";
import { idOrNotFound } from "../../../../_components/staff-page";
import { StaffShell } from "../../../../_components/StaffShell";
import { requireTestStaffPage } from "../../../_components/ai/test-page";
import { TestNav } from "../../../_components/ai/TestNav";
import { SaveCaseForm } from "./_components/SaveCaseForm";

/** No title outside the test environment, where this page is a plain 404. */
export function generateMetadata(): Metadata {
  return isStagingEnv() ? { title: "Save as a test case" } : {};
}

/**
 * Save an answer's chat as a test case (test environment only, staff only). The page reads the
 * chat's codes only (the grading, the stored themes); the chat itself is read, and logged, when the
 * case is saved.
 */
export default async function SaveTestCasePage({ params }: { params: Promise<{ responseId: string }> }) {
  const { responseId } = await params;
  const { ctx, staff } = await requireTestStaffPage(`/staff/test/answers/${responseId}/save`);
  const id = idOrNotFound(responseId);
  const prefill = await loadPrefill(ctx, staff, id);
  const { hasNotes, ...form } = prefill;

  return (
    <StaffShell current="test" title="Save as a test case" back={{ href: `/staff/test/answers/${id}`, label: "The answer" }}>
      <div className="flex flex-col gap-6">
        <TestNav current="answers" />
        <p className="text-sm">
          A test case keeps this chat and what you expect the AI to find, so you can run it again after a prompt change or on
          another model. Unlike everything else here, it&apos;s kept until you delete it, and Start over keeps it too.
        </p>
        <SaveCaseForm responseId={id} prefill={form} hasNotes={hasNotes} />
      </div>
    </StaffShell>
  );
}

async function loadPrefill(ctx: AppContext, staff: StaffRow, responseId: string): Promise<SaveCasePrefill> {
  try {
    return await prepareSaveCase(ctx, staff, responseId);
  } catch (error) {
    if (isAppError(error) && error.code === "not_found") notFound();
    throw error;
  }
}
