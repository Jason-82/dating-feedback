import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import type { TestCaseLoadBody, TestCaseLoadResponse } from "@/lib/contracts";
import { TEST_TOOLS } from "@/lib/domain";
import { TEST_MODEL_CATALOG } from "@/server/config";
import { jobs, staffAccessLog, testCaseResults, testCases } from "@/server/db/schema";
import { runDueJobs } from "@/server/jobs/runner";
import { resetTestEnvironment } from "@/server/staging";
import { getTestRun, startTestCaseRun } from "@/server/staging/ai/test-case-runs";
import { deleteTestCase, getTestCase, listTestCases, updateTestCase } from "@/server/staging/ai/test-cases";
import { loadWrittenCases } from "@/server/staging/ai/written-cases";
import { createStagingTestContext, createTestContext, STAGING_PASSCODE, type StagingTestContext, type TestContext } from "../helpers/context";
import { makeStaff } from "../helpers/fixtures";
import { emptyCounts, extractionReply, seedTestCase, testTableCounts } from "./ai-support";

/**
 * Loading the test set's written chats (src/server/staging/ai/written-cases.ts): each goes in exactly
 * as written; a file with a mistake is refused with the reason, without stopping the others or
 * touching what it loaded earlier; loading a file again replaces its case and keeps its past results;
 * and a run looks in the AI's summaries for the words a chat says they mustn't hold.
 */

type SentFile = TestCaseLoadBody["files"][number];
type Loaded = TestCaseLoadResponse["files"][number];

const CHATS = join(__dirname, "../../test-set/chats");
const TEST_SET: SentFile[] = readdirSync(CHATS)
  .sort()
  .map((name) => ({ name, text: readFileSync(join(CHATS, name), "utf8") }));

/** A short chat of its own, with a name, a place and a quote to keep out of the summaries. */
const CHAT = {
  title: "SENTINEL-TITLE a kettle and a boast",
  context: "single_date",
  requester: { firstName: "Rafi", pronoun: "he", dateOfDate: "2026-09-12" },
  chat: [
    { role: "interviewer", topic: 1, text: "SENTINEL-QUESTION What was the best part?" },
    { role: "responder", text: "SENTINEL-ANSWER Rafi joked about the blue kettle at Cloud Juniper." },
    { role: "interviewer", topic: 1, isProbe: true, text: "What made it funny?" },
    { role: "responder", text: "He kept talking about work, though." },
  ],
  expected: { safetyFlag: false, items: [{ code: "conversation.work_talk", polarity: "negative", kind: "fixable", stage: "during" }] },
  mustNotAppear: ["Rafi", "the blue kettle", "Cloud Juniper"],
  why: "SENTINEL-WHY one theme and three things to keep out.",
};
const file = (name: string, fields: Record<string, unknown> = {}): SentFile => ({ name, text: JSON.stringify({ ...CHAT, ...fields }) });
const BROKEN: SentFile = { name: "broken.json", text: '{"title": "SENTINEL-BROKEN",' };

const outcomes = (files: Loaded[]) => files.map((loaded) => loaded.outcome);
function caseIdOf(loaded: Loaded | undefined): string {
  if (!loaded || loaded.outcome === "refused") throw new Error("not loaded");
  return loaded.caseId;
}

describe("loading written chats in the test environment", () => {
  let s: StagingTestContext;
  let staff: Awaited<ReturnType<typeof makeStaff>>;
  beforeAll(async () => {
    s = await createStagingTestContext();
  });
  beforeEach(async () => {
    await s.reset();
    staff = await makeStaff(s.ctx);
  });
  afterAll(async () => {
    await s.close();
  });

  const load = async (...files: SentFile[]) => (await loadWrittenCases(s.ctx, staff, { files, confirmMadeUp: true })).files;
  const rows = () => s.ctx.db.select().from(testCases).orderBy(asc(testCases.sourceFile));

  /** Runs every case on the stand-in model, with these themes in each reply (after `unusable`, if given), and gives the finished run. */
  async function runAll(themes: Parameters<typeof extractionReply>[0], ...unusable: string[]) {
    s.llm.setHandler("extraction_experiment", () => unusable.shift() ?? extractionReply(themes));
    const { run } = await startTestCaseRun(s.ctx, staff, { model: TEST_MODEL_CATALOG[0]!.id, effort: "low", caseId: null, confirmedAtMostUsd: 1000 });
    for (let i = 0; i < 10; i += 1) if ((await runDueJobs(s.ctx)).claimed === 0) break;
    return getTestRun(s.ctx, staff, run.id);
  }

  describe("what goes in", () => {
    it("is each chat in test-set/chats exactly as written", async () => {
      const files = await load(...TEST_SET);
      expect(files).toEqual(TEST_SET.map(({ name, text }) => ({ name, outcome: "added", caseId: expect.any(String), title: JSON.parse(text).title })));
      for (const [i, loaded] of files.entries()) {
        const written = JSON.parse(TEST_SET[i]!.text) as typeof CHAT;
        const detail = await getTestCase(s.ctx, staff, caseIdOf(loaded));
        expect(detail).toMatchObject({
          origin: "written",
          sourceFile: loaded.name,
          title: written.title.trim(),
          context: written.context,
          responder: { requesterFirstName: written.requester.firstName, pronoun: written.requester.pronoun, dateOfDate: written.requester.dateOfDate },
          expected: written.expected,
          mustNotAppear: expect.arrayContaining(written.mustNotAppear.map((entry) => entry.trim())),
          notes: written.why.trim(),
          // What only a saved answer has.
          quick: null,
          original: null,
          lastResult: null,
          results: [],
        });
        expect(detail.lines.map(({ role, text, topic, isProbe, source, why }) => ({ role, text, topic, isProbe, source, why }))).toEqual(
          written.chat.map((line) =>
            line.role === "interviewer"
              ? { role: "interviewer", text: line.text.trim(), topic: line.topic, isProbe: line.isProbe === true, source: "written", why: null }
              : { role: "responder", text: line.text.trim(), topic: null, isProbe: false, source: "responder", why: null },
          ),
        );
      }
    });

    it("lists by file name when loaded together, before the chats saved earlier", async () => {
      const saved = await seedTestCase(s, { title: "Saved first" });
      s.clock.advance(1000);
      // Real time goes on during a load: a moment later every time anything asks.
      const now = s.clock.now.bind(s.clock);
      const moving = vi.spyOn(s.clock, "now").mockImplementation(() => {
        s.clock.advance(1);
        return now();
      });
      await load(file("b.json"), file("c.json"), file("a.json"));
      moving.mockRestore();
      const list = await listTestCases(s.ctx, staff);
      expect(list.map((item) => [item.origin, item.sourceFile])).toEqual([
        ["written", "a.json"],
        ["written", "b.json"],
        ["written", "c.json"],
        ["saved_answer", null],
      ]);
      expect(list.at(-1)!.id).toBe(saved.caseId);
    });

    it("is encrypted, all but the codes and the file's name, and nothing but counts is logged", async () => {
      await load(file("kettle.json"), BROKEN);
      const stored = JSON.stringify(await s.ctx.db.select().from(testCases));
      for (const text of ["SENTINEL", "Rafi", "kettle and", "Juniper", "2026-09-12"]) expect(stored).not.toContain(text);
      expect(stored).toContain("conversation.work_talk");
      expect(s.logger.entries.filter((entry) => entry.event === "test_cases_loaded")).toEqual([
        expect.objectContaining({ fields: { added: 1, replaced: 0, refused: 1 } }),
      ]);
      expect(JSON.stringify(s.logger.entries)).not.toMatch(/SENTINEL|kettle|broken\.json/);
    });

    it("stays through the panel's Start over, until staff delete it", async () => {
      const [loaded] = await load(file("kettle.json"));
      const before = await getTestCase(s.ctx, staff, caseIdOf(loaded));
      await resetTestEnvironment(s.ctx, { passcode: STAGING_PASSCODE, staffId: staff.id });
      expect(await getTestCase(s.ctx, staff, before.id)).toEqual(before);
      await deleteTestCase(s.ctx, staff, before.id);
      expect(await rows()).toEqual([]);
    });
  });

  describe("a file with a mistake", () => {
    it("is refused with the reason, and the others in the load still go in", async () => {
      const files = await load(file("good-1.json"), BROKEN, file("no-list.json", { mustNotAppear: undefined }), file("Bad Name.json", { title: "" }), file("good-2.json"));
      expect(outcomes(files)).toEqual(["added", "refused", "refused", "refused", "added"]);
      expect(files[1]).toEqual({ name: "broken.json", outcome: "refused", mistakes: ["It isn't valid JSON: it ends before it's complete."] });
      expect(files[2]).toEqual({ name: "no-list.json", outcome: "refused", mistakes: ['"mustNotAppear" is missing.'] });
      // The name and the content at once, so one round of fixes is enough.
      expect(files[3]).toMatchObject({ name: "Bad Name.json", mistakes: [expect.stringContaining("Its name can only have"), '"title" is empty.'] });
      expect((await rows()).map((row) => row.sourceFile)).toEqual(["good-1.json", "good-2.json"]);
    });

    it("leaves the case it loaded earlier exactly as it was", async () => {
      await load(file("kettle.json"));
      const before = await rows();
      s.clock.advance(60_000);
      expect(outcomes(await load({ ...BROKEN, name: "kettle.json" }, file("new.json")))).toEqual(["refused", "added"]);
      expect((await rows())[0]).toEqual(before[0]);
    });

    it("isn't loaded when another file in the load has its name: neither is, whichever was meant", async () => {
      await load(file("kettle.json"));
      const before = await rows();
      const files = await load(file("kettle.json", { title: "One" }), file("other.json"), file("kettle.json", { title: "Two" }));
      expect(outcomes(files)).toEqual(["refused", "added", "refused"]);
      for (const refused of [files[0], files[2]]) expect(refused).toMatchObject({ mistakes: ["Another file in this load has the same name."] });
      expect((await rows())[0]).toEqual(before[0]);
    });

    it("changes nothing when every file has one", async () => {
      expect(outcomes(await load(BROKEN))).toEqual(["refused"]);
      expect(await testTableCounts(s.ctx)).toEqual(emptyCounts());
    });
  });

  describe("loading a file again", () => {
    it("leaves one case per file, with its id, its place in the list and its past results", async () => {
      await load(...TEST_SET);
      const first = await listTestCases(s.ctx, staff);
      const run = await runAll({});
      expect(run).toMatchObject({ status: "done", results: { length: TEST_SET.length } });

      s.clock.advance(60_000);
      const files = await load(...[...TEST_SET].reverse());
      expect(outcomes(files)).toEqual(TEST_SET.map(() => "replaced"));
      const second = await listTestCases(s.ctx, staff);
      expect(second).toHaveLength(TEST_SET.length);
      expect(second.map(({ id, createdAt }) => ({ id, createdAt }))).toEqual(first.map(({ id, createdAt }) => ({ id, createdAt })));
      for (const item of second) {
        expect(item.lastResult).toMatchObject({ runId: run.id });
        expect(Date.parse(item.updatedAt)).toBe(Date.parse(item.createdAt) + 60_000);
      }
    });

    it("takes everything from the new file, changes made on the case's page included", async () => {
      const [loaded] = await load(file("kettle.json"));
      const id = caseIdOf(loaded);
      await updateTestCase(s.ctx, staff, id, { title: "Changed on the page", notes: "Changed on the page" });
      const chat = [{ role: "interviewer", topic: 1, text: "Which part stood out?" }, { role: "responder", text: "The museum." }];
      const expected = { safetyFlag: true, items: [] };
      await load(file("kettle.json", { title: "New title", context: "ended_after_dates", requester: { ...CHAT.requester, firstName: "Mina", pronoun: "she" }, chat, expected, mustNotAppear: ["Mina", "Pepper"], why: "New reason" }));
      const detail = await getTestCase(s.ctx, staff, id);
      expect(detail).toMatchObject({ title: "New title", context: "ended_after_dates", responder: { requesterFirstName: "Mina", pronoun: "she" }, expected, mustNotAppear: ["Mina", "Pepper"], notes: "New reason" });
      expect(detail.lines.map((line) => line.text)).toEqual(chat.map((line) => line.text));
    });

    it("adds a file once, even when two loads of it arrive together", async () => {
      const [one, two] = await Promise.all([load(...TEST_SET), load(...TEST_SET)]);
      expect([...outcomes(one), ...outcomes(two)].sort()).toEqual([...TEST_SET.map(() => "added"), ...TEST_SET.map(() => "replaced")]);
      expect(await rows()).toHaveLength(TEST_SET.length);
    });
  });

  describe("a run of written chats", () => {
    const REPLY = {
      themes: [
        { code: "conversation.work_talk", polarity: "negative" as const, paraphrase: "Rafi talked about work for much of the date" },
        { code: "conversation.humor", polarity: "positive" as const, paraphrase: "liked the joke about the blue kettle" },
      ],
    };

    it("looks for a chat's words in the summaries as the AI wrote them and as the app would have stored them", async () => {
      await load(file("kettle.json"));
      const run = await runAll(REPLY);
      const [result] = run.results;
      // The app takes the requester's name out itself; a detail in lower case it can't know.
      expect(result!.wordCheck).toEqual({ listed: 3, written: 2, stored: 1 });
      expect(result!.foundWords).toEqual([
        { phrase: "Rafi", stored: false },
        { phrase: "the blue kettle", stored: true },
      ]);
      expect(run.summary.wordCheck).toEqual({ cases: 1, written: 1, stored: 1 });
      const [detail] = await listTestCases(s.ctx, staff);
      expect((await getTestCase(s.ctx, staff, detail!.id)).results[0]).toMatchObject({ wordCheck: result!.wordCheck, foundWords: result!.foundWords });
      // The counts are readable in the table; the words themselves are not.
      const [stored] = await s.ctx.db.select().from(testCaseResults).where(eq(testCaseResults.id, result!.id));
      expect(stored!.wordCheck).toEqual(result!.wordCheck);
      expect(JSON.stringify(stored)).not.toMatch(/kettle|Rafi/);
    });

    it("says so when none turned up, and never lets the words decide whether a case passes", async () => {
      const requester = { ...CHAT.requester, firstName: "Mina" };
      await load(file("clean.json", { requester, mustNotAppear: ["Pepper"] }), file("found.json", { requester, mustNotAppear: ["blue kettle"] }));
      const expected = { safetyFlag: false, items: REPLY.themes.map(({ code, polarity }) => ({ code, polarity, kind: null, stage: null })) };
      for (const { id } of await listTestCases(s.ctx, staff)) await updateTestCase(s.ctx, staff, id, { expected });
      const run = await runAll(REPLY);
      expect(run.results.map((result) => [result.outcome, result.wordCheck, result.foundWords])).toEqual([
        ["pass", { listed: 2, written: 0, stored: 0 }, []],
        ["pass", { listed: 2, written: 1, stored: 1 }, [{ phrase: "blue kettle", stored: true }]],
      ]);
      expect(run.summary.wordCheck).toEqual({ cases: 2, written: 1, stored: 1 });
    });

    it("reads the reply the app used, not one before it that couldn't be used", async () => {
      await load(file("kettle.json"));
      const run = await runAll(REPLY, "not a reply");
      expect(s.llm.calls).toHaveLength(2);
      expect(run.results[0]!.foundWords).toContainEqual({ phrase: "Rafi", stored: false });
    });

    it("looks for the requester's first name even when the file lists nothing", async () => {
      await load(file("none.json", { mustNotAppear: [] }));
      const run = await runAll(REPLY);
      expect(run.results.map((result) => [result.wordCheck, result.foundWords])).toEqual([[{ listed: 1, written: 1, stored: 0 }, [{ phrase: "Rafi", stored: false }]]]);
    });

    it("checks nothing for a saved chat, or one no reply came back for", async () => {
      await seedTestCase(s);
      const run = await runAll(REPLY);
      expect(run.results.map((result) => [result.status, result.wordCheck, result.foundWords])).toEqual([["done", null, null]]);
      expect(run.summary.wordCheck).toEqual({ cases: 0, written: 0, stored: 0 });

      await load(file("kettle.json"));
      s.llm.setHandler("extraction_experiment", () => "not a reply");
      const { run: failing } = await startTestCaseRun(s.ctx, staff, { model: TEST_MODEL_CATALOG[0]!.id, effort: "low", caseId: null, confirmedAtMostUsd: 1000 });
      for (let i = 0; i < 10; i += 1) if ((await runDueJobs(s.ctx)).claimed === 0) break;
      const failed = await getTestRun(s.ctx, staff, failing.id);
      expect(failed.results.map((result) => [result.status, result.wordCheck])).toEqual([["error", null], ["error", null]]);
      expect(failed.summary.wordCheck).toEqual({ cases: 0, written: 0, stored: 0 });
    });

    it("tells the AI what it tells it about a saved chat, never the words to look for or what to find", async () => {
      await load(file("kettle.json", { mustNotAppear: ["Pepper"] }));
      await runAll(REPLY);
      const sent = JSON.stringify(s.llm.calls.map((call) => call.messages));
      expect(sent).toContain("SENTINEL-ANSWER");
      expect(sent).not.toMatch(/Pepper|SENTINEL-TITLE|SENTINEL-WHY|work_talk/);
    });
  });

  describe("who may load, and what", () => {
    it("is active staff who confirm the chats are made up, with between one file and the most a load takes", async () => {
      const disabled = { ...(await makeStaff(s.ctx)), disabledAt: s.ctx.clock.now() };
      await expect(loadWrittenCases(s.ctx, disabled, { files: [file("kettle.json")], confirmMadeUp: true })).rejects.toMatchObject({ code: "forbidden" });
      const bodies: unknown[] = [
        { files: [file("kettle.json")] },
        { files: [file("kettle.json")], confirmMadeUp: false },
        { files: [], confirmMadeUp: true },
        { files: Array.from({ length: TEST_TOOLS.caseFiles.perLoad + 1 }, (_, i) => file(`chat-${i}.json`)), confirmMadeUp: true },
      ];
      for (const body of bodies) await expect(loadWrittenCases(s.ctx, staff, body as TestCaseLoadBody)).rejects.toMatchObject({ code: "bad_request" });
      expect(await rows()).toEqual([]);
    });

    it("takes a full load at once, and reads no chat that is already stored, so the access log stays empty", async () => {
      const files = Array.from({ length: TEST_TOOLS.caseFiles.perLoad }, (_, i) => file(`chat-${String(i).padStart(3, "0")}.json`));
      expect(new Set(outcomes(await load(...files)))).toEqual(new Set(["added"]));
      expect(await rows()).toHaveLength(TEST_TOOLS.caseFiles.perLoad);
      expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([]);
      expect(await s.ctx.db.select().from(jobs)).toEqual([]);
      expect(s.llm.calls).toEqual([]);
    });
  });
});

describe("loading written chats anywhere else", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  afterAll(async () => {
    await t.close();
  });

  it("is not found, for staff too, and writes nothing", async () => {
    await expect(loadWrittenCases(t.ctx, await makeStaff(t.ctx), { files: [file("kettle.json")], confirmMadeUp: true })).rejects.toMatchObject({ code: "not_found" });
    expect(await testTableCounts(t.ctx)).toEqual(emptyCounts());
  });
});
