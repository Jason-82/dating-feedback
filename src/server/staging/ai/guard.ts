import type { AppConfig, StagingConfig } from "../../config";
import type { AppContext } from "../../context";
import { assertActiveStaff, recordStaffAccess, type StaffActor } from "../../moderation/access-log";
import { assertStaging } from "../environment";

/**
 * The locks every AI testing tools service starts with, and the access log for their reads of chat
 * content. Spec (Security): staff read transcripts only for safety cases and, in the test
 * environment, in these tools; every read goes in the access log, written before anything is decrypted.
 */

/** Not found outside the test environment, as if the tools didn't exist; refused for a disabled staff account. */
export function assertTestToolsCaller(ctx: { config: Pick<AppConfig, "staging"> }, staff: StaffActor): StagingConfig {
  const staging = assertStaging(ctx);
  assertActiveStaff(staff);
  return staging;
}

/** The fixed reason each kind of read records (staff_access_log.reason). */
export const TEST_TOOLS_ACCESS = {
  answer: "Test environment: reviewing what the AI did with this answer",
  /** Checking that a question newly marked as bad is one of the interviewer's (only roles and kinds are read). */
  grade: "Test environment: checking the questions marked as bad in a grade",
  saveCase: "Test environment: saving a chat as a test case",
  testCase: "Test environment: reading a saved test case",
  run: "Test environment: reading a test-case run",
  export: "Test environment: downloading the test data",
} as const;
export type TestToolsRead = keyof typeof TEST_TOOLS_ACCESS;

/**
 * Records one read of chat content (object type interview_transcript): an interview's id for an
 * answer, a test case's or a run's id, or LIST_ACCESS_OBJECT_ID for a download of many.
 */
export async function logTestToolsRead(
  ctx: Pick<AppContext, "config" | "db" | "clock">,
  staff: StaffActor,
  kind: TestToolsRead,
  objectId: string,
): Promise<void> {
  assertTestToolsCaller(ctx, staff);
  await recordStaffAccess(ctx, staff, { objectType: "interview_transcript", objectId, reason: TEST_TOOLS_ACCESS[kind] });
}
