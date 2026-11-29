import { and, desc, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import type { TestToolsOverview } from "@/lib/contracts";
import type { AppContext } from "../../context";
import { interviews, requests, responses, testCaseRuns, testCases, testGrades, users } from "../../db/schema";
import type { StaffActor } from "../../moderation/access-log";
import { exportParts } from "./export";
import { assertTestToolsCaller } from "./guard";

/**
 * The test panel's "AI testing" section: how many answers there are and how many are still to grade,
 * how many test cases, whether a run is going, and the parts of the download. Counts and ids only,
 * by direct queries, so opening the panel reads no chat and writes no access-log row.
 */
export async function testToolsOverview(ctx: AppContext, staff: StaffActor): Promise<TestToolsOverview> {
  assertTestToolsCaller(ctx, staff);
  const answers = await countAnswers(ctx, undefined);
  // The Answers page's "To grade" filter: an ended chat whose themes are in (or failed, or were skipped),
  // still there to read, with no verdict yet. The same rule, so the number matches the filter.
  const toGrade = await countAnswers(
    ctx,
    and(
      isNotNull(interviews.endedAt),
      inArray(interviews.extractionStatus, ["done", "failed", "skipped"]),
      isNotNull(interviews.transcriptEnc),
      isNull(testGrades.verdict),
    ),
  );
  const [cases] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(testCases);
  const [active] = await ctx.db
    .select({ id: testCaseRuns.id })
    .from(testCaseRuns)
    .where(inArray(testCaseRuns.status, ["queued", "running"]))
    .orderBy(desc(testCaseRuns.createdAt))
    .limit(1);
  return {
    answers,
    toGrade,
    testCases: Number(cases?.n ?? 0),
    activeRunId: active?.id ?? null,
    exportParts: await exportParts(ctx, staff),
  };
}

/** Answers as the Answers page lists them (every response, with its link and the link's owner), matching `where`. */
async function countAnswers(ctx: Pick<AppContext, "db">, where: SQL | undefined): Promise<number> {
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(responses)
    .innerJoin(requests, eq(requests.id, responses.requestId))
    .innerJoin(users, eq(users.id, requests.userId))
    .leftJoin(interviews, eq(interviews.responseId, responses.id))
    .leftJoin(testGrades, eq(testGrades.interviewId, interviews.id))
    .where(where);
  return Number(row?.n ?? 0);
}
