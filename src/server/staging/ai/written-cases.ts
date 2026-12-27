import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { TestCaseLoadBody, type TestCaseLoadResponse, type TestLoadedFile } from "@/lib/contracts";
import { realNow } from "../../clock";
import type { AppContext } from "../../context";
import type { Db } from "../../db/client";
import { testCases } from "../../db/schema";
import { parseBody, type StaffActor } from "../../moderation/access-log";
import { checkCaseFile, fileNameMistake, type CaseFileCheck, type WrittenCase } from "./case-files";
import { sealCaseMustNotAppear, sealCaseNotes, sealCaseResponder, sealCaseTitle, sealCaseTranscript, transcriptEntriesOf } from "./codecs";
import { assertTestToolsCaller } from "./guard";
import { estimateSubjectOf } from "./pricing";

/**
 * Loads the test set's written chats (test-set/README.md) as test cases, kept like the saved ones.
 * Each file stands on its own: one with a mistake is refused with the reasons and changes nothing,
 * so a case loaded from it earlier stays as it was, and the others still go in. A file already
 * loaded replaces its case in place, keeping the case's id and with it its past results. Whether a
 * chat is made up is staff's word (the box they tick), as it is for a saved answer.
 */

/** Takes loads one at a time (released at commit, so the transaction pooler is fine with it): two at once can't both add a file. */
const LOAD_LOCK = sql`select pg_advisory_xact_lock(hashtext('test_cases:load'))`;

const SAME_NAME = "Another file in this load has the same name.";

type SentFile = TestCaseLoadBody["files"][number];

export async function loadWrittenCases(ctx: AppContext, staff: StaffActor, body: TestCaseLoadBody): Promise<TestCaseLoadResponse> {
  assertTestToolsCaller(ctx, staff);
  const { files } = parseBody(TestCaseLoadBody, body);
  const checked = files.map((file) => ({ name: file.name, check: checkFile(file, files) }));
  // One time for the whole load: cases of the same time are listed and run by file name.
  const now = realNow(ctx.clock);
  const loaded = await ctx.db.transaction(async (db): Promise<TestLoadedFile[]> => {
    await db.execute(LOAD_LOCK);
    const caseIds = await caseIdsByFile(db, files.map((file) => file.name));
    const outcomes: TestLoadedFile[] = [];
    for (const { name, check } of checked) {
      outcomes.push(check.ok ? await storeCase({ ...ctx, db }, staff, { name, testCase: check.testCase, caseId: caseIds.get(name) ?? null, now }) : { name, outcome: "refused", mistakes: check.mistakes });
    }
    return outcomes;
  });
  const count = (outcome: TestLoadedFile["outcome"]) => loaded.filter((file) => file.outcome === outcome).length;
  ctx.logger.info("test_cases_loaded", { added: count("added"), replaced: count("replaced"), refused: count("refused") });
  return { files: loaded };
}

/** A file's name and content together: both are reported, so one round of fixes is enough. */
function checkFile(file: SentFile, files: readonly SentFile[]): CaseFileCheck {
  const content = checkCaseFile(file.text);
  const name = fileNameMistake(file.name) ?? (files.filter((other) => other.name === file.name).length > 1 ? SAME_NAME : null);
  if (name === null) return content;
  return { ok: false, mistakes: [name, ...(content.ok ? [] : content.mistakes)] };
}

async function caseIdsByFile(db: Db, names: string[]): Promise<Map<string | null, string>> {
  const rows = await db.select({ id: testCases.id, sourceFile: testCases.sourceFile }).from(testCases).where(inArray(testCases.sourceFile, names));
  return new Map(rows.map((row) => [row.sourceFile, row.id]));
}

/** Adds a file's case, or replaces the one it was loaded as before (`caseId`). */
async function storeCase(
  ctx: AppContext,
  staff: StaffActor,
  { name, testCase, caseId, now }: { name: string; testCase: WrittenCase; caseId: string | null; now: Date },
): Promise<TestLoadedFile> {
  const id = caseId ?? randomUUID();
  const columns = columnsOf(ctx, id, testCase, now);
  if (caseId === null) {
    await ctx.db.insert(testCases).values({ id, origin: "written", sourceFile: name, createdByStaffId: staff.id, createdAt: now, ...columns });
  } else {
    await ctx.db.update(testCases).set(columns).where(eq(testCases.id, id));
  }
  return { name, outcome: caseId === null ? "added" : "replaced", caseId: id, title: testCase.title };
}

/** What a file sets on its case, new or replaced. */
function columnsOf(ctx: Pick<AppContext, "crypto">, id: string, testCase: WrittenCase, now: Date) {
  const { title, context, responder, entries, expected, mustNotAppear, why } = testCase;
  return {
    titleEnc: sealCaseTitle(ctx.crypto, id, title),
    context,
    transcriptEnc: sealCaseTranscript(ctx.crypto, id, { v: 1, entries }),
    responderEnc: sealCaseResponder(ctx.crypto, id, responder),
    userMessageChars: estimateSubjectOf({ context, entries: transcriptEntriesOf(entries, now) }).userMessageChars,
    expected,
    mustNotAppearEnc: sealCaseMustNotAppear(ctx.crypto, id, mustNotAppear),
    notesEnc: sealCaseNotes(ctx.crypto, id, why),
    updatedAt: now,
  };
}
