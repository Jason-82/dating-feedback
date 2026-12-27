import type { Metadata } from "next";
import { Card } from "@/components/ui";
import { isStagingEnv } from "@/server/config";
import { StaffShell } from "../../../_components/StaffShell";
import { requireTestStaffPage } from "../../_components/ai/test-page";
import { TestNav } from "../../_components/ai/TestNav";
import { LoadCasesForm } from "./_components/LoadCasesForm";

/** No title outside the test environment, where this page is a plain 404. */
export function generateMetadata(): Metadata {
  return isStagingEnv() ? { title: "Load written chats" } : {};
}

/** Loads the test set's written chats as test cases (test environment only, staff only). Reads nothing stored. */
export default async function LoadCasesPage() {
  await requireTestStaffPage("/staff/test/cases/load");
  return (
    <StaffShell
      current="test"
      title="Load written chats"
      subtitle="Made-up chats, each in its own file with what the AI should find. They become test cases, next to the ones you saved."
      back={{ href: "/staff/test/cases", label: "Test cases" }}
    >
      <div className="flex flex-col gap-8">
        <TestNav current="cases" />
        <Card>
          <LoadCasesForm />
        </Card>
      </div>
    </StaffShell>
  );
}
