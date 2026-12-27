import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { POST as saveCase } from "@/app/api/staff/test/answers/[responseId]/test-case/route.staging";
import { DELETE as deleteCase, PATCH as updateCase } from "@/app/api/staff/test/cases/[caseId]/route.staging";
import { POST as loadCases } from "@/app/api/staff/test/cases/route.staging";
import { POST as cancelRun } from "@/app/api/staff/test/runs/[runId]/cancel/route.staging";
import { GET as getRun } from "@/app/api/staff/test/runs/[runId]/route.staging";
import { POST as startRun } from "@/app/api/staff/test/runs/route.staging";
import { TEST_TOOLS } from "@/lib/domain";
import { createSession, SESSION_COOKIE, STAFF_SESSION_COOKIE } from "@/server/auth";
import { TEST_MODEL_CATALOG } from "@/server/config";
import { jobs, staffAccessLog, staffUsers, testCaseRuns, testCases } from "@/server/db/schema";
import { createStagingTestContext, createTestContext, STAGING_URL, type StagingTestContext, type TestContext } from "../helpers/context";
import { callRoute, useContextForRoutes, type CallOptions } from "../helpers/http";
import { makeUser } from "../helpers/fixtures";
import { answerChat, emptyCounts, extractionReply, seedTestCase, testTableCounts } from "./ai-support";
import { signedInStaff } from "./support";

/**
 * The test cases' API (/api/staff/test/answers/[responseId]/test-case, cases, cases/[caseId], runs,
 * runs/[runId] and runs/[runId]/cancel): 404 outside the test environment for everyone, before any
 * other check and with nothing written; in it, signed-in active staff only, the Origin check on every
 * change, bodies checked, then one service call.
 */

const NOW = "2026-11-20T10:00:00.000Z";
const MODEL = TEST_MODEL_CATALOG[0]!.id;
type Extra = Pick<CallOptions<Record<string, string>>, "cookies" | "origin">;
interface Ids {
  responseId: string;
  caseId: string;
  runId: string;
}

const SAVE_BODY = {
  title: "Work talk",
  expected: { safetyFlag: false, items: [{ code: "conversation.work_talk", polarity: "negative", kind: null, stage: null }] },
  copyNotes: false,
  confirmPretend: true,
};

/** A written chat as its file would hold it. */
const CHAT = {
  title: "Work talk",
  context: "single_date",
  requester: { firstName: "Rafi", pronoun: "he", dateOfDate: "2026-09-12" },
  chat: [
    { role: "interviewer", topic: 1, text: "What was the best part?" },
    { role: "responder", text: "Nothing much. He talked about work." },
  ],
  expected: SAVE_BODY.expected,
  mustNotAppear: ["Rafi"],
  why: "One theme.",
};
const LOAD_BODY = { files: [{ name: "chat-001.json", text: JSON.stringify(CHAT) }], confirmMadeUp: true };

const ROUTES: [string, (ids: Ids, extra: Extra) => ReturnType<typeof callRoute>][] = [
  [
    "POST answers/[responseId]/test-case",
    (ids, extra) => callRoute(saveCase, { path: `/api/staff/test/answers/${ids.responseId}/test-case`, params: { responseId: ids.responseId }, body: SAVE_BODY, ...extra }),
  ],
  ["POST cases", (_ids, extra) => callRoute(loadCases, { path: "/api/staff/test/cases", body: LOAD_BODY, ...extra })],
  [
    "PATCH cases/[caseId]",
    (ids, extra) => callRoute(updateCase, { method: "PATCH", path: `/api/staff/test/cases/${ids.caseId}`, params: { caseId: ids.caseId }, body: { title: "Renamed" }, ...extra }),
  ],
  ["DELETE cases/[caseId]", (ids, extra) => callRoute(deleteCase, { method: "DELETE", path: `/api/staff/test/cases/${ids.caseId}`, params: { caseId: ids.caseId }, ...extra })],
  [
    "POST runs",
    (_ids, extra) => callRoute(startRun, { path: "/api/staff/test/runs", body: { model: MODEL, effort: "low", caseId: null, confirmedAtMostUsd: 1000 }, ...extra }),
  ],
  ["GET runs/[runId]", (ids, extra) => callRoute(getRun, { path: `/api/staff/test/runs/${ids.runId}`, params: { runId: ids.runId }, ...extra })],
  [
    "POST runs/[runId]/cancel",
    (ids, extra) => callRoute(cancelRun, { method: "POST", path: `/api/staff/test/runs/${ids.runId}/cancel`, params: { runId: ids.runId }, ...extra }),
  ],
];
const CHANGES = ROUTES.filter(([name]) => !name.startsWith("GET"));

describe("the test cases' API outside the test environment", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await t.reset(NOW);
    useContextForRoutes(t.ctx);
  });
  afterAll(async () => {
    await t.close();
  });

  it.each(ROUTES)("%s answers 404 to everyone, staff and cross-site callers included, and writes nothing", async (_name, call) => {
    const user = await makeUser(t.ctx);
    const staff = await signedInStaff(t.ctx);
    const requester = await createSession(t.ctx, { userId: user.id });
    const ids = { responseId: randomUUID(), caseId: randomUUID(), runId: randomUUID() };
    for (const extra of [
      {},
      { cookies: staff.cookies },
      { cookies: { [SESSION_COOKIE]: requester.token } },
      { cookies: staff.cookies, origin: "https://evil.example" },
      { cookies: staff.cookies, origin: null },
    ] satisfies Extra[]) {
      const res = await call(ids, extra);
      expect(res.status).toBe(404);
      expect(res.json).toEqual({ error: { code: "not_found", message: "Not found." } });
    }
    expect(await testTableCounts(t.ctx)).toEqual(emptyCounts());
    expect(await t.ctx.db.select().from(staffAccessLog)).toEqual([]);
    expect(await t.ctx.db.select().from(jobs)).toEqual([]);
  });
});

describe("the test cases' API in the test environment", () => {
  let s: StagingTestContext;
  beforeAll(async () => {
    s = await createStagingTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await s.reset(NOW);
    useContextForRoutes(s.ctx);
    s.llm.setHandler("extraction_experiment", () => extractionReply());
  });
  afterAll(async () => {
    await s.close();
  });

  /** A chat to save, a saved case and a run going, so every route has something real to act on. */
  async function somethingToActOn(): Promise<Ids> {
    const chat = await answerChat(s);
    const { caseId } = await seedTestCase(s);
    const runId = randomUUID();
    await s.ctx.db.insert(testCaseRuns).values({
      id: runId,
      model: MODEL,
      effort: "low",
      extractionVersion: "extraction-v1",
      promptFingerprint: "abc",
      scope: "all",
      caseCount: 0,
      batchCount: 0,
      estimate: { aboutUsd: 0, atMostUsd: 0, basis: "typical" },
      createdAt: s.clock.now(),
    });
    return { responseId: chat.responseId, caseId, runId };
  }

  async function snapshot() {
    return {
      counts: await testTableCounts(s.ctx),
      access: await s.ctx.db.select().from(staffAccessLog),
      cases: await s.ctx.db.select().from(testCases),
      runs: await s.ctx.db.select().from(testCaseRuns),
    };
  }

  it.each(ROUTES)("%s refuses anyone but signed-in, active staff, and changes nothing", async (_name, call) => {
    const ids = await somethingToActOn();
    const user = await makeUser(s.ctx);
    const requester = await createSession(s.ctx, { userId: user.id });
    const disabled = await signedInStaff(s.ctx);
    await s.ctx.db.update(staffUsers).set({ disabledAt: s.ctx.clock.now() }).where(eq(staffUsers.id, disabled.staff.id));
    const before = await snapshot();
    for (const cookies of [undefined, { [SESSION_COOKIE]: requester.token }, disabled.cookies, { [STAFF_SESSION_COOKIE]: "not-a-session" }]) {
      const res = await call(ids, { cookies, origin: STAGING_URL });
      expect(res.status).toBe(401);
    }
    expect(await snapshot()).toEqual(before);
  });

  it.each(CHANGES)("%s refuses a cross-site request, even from staff, and changes nothing", async (_name, call) => {
    const ids = await somethingToActOn();
    const { cookies } = await signedInStaff(s.ctx);
    const before = await snapshot();
    for (const origin of ["https://evil.example", null]) {
      const res = await call(ids, { cookies, origin });
      expect(res.status).toBe(403);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("checks bodies and ids before doing anything", async () => {
    const ids = await somethingToActOn();
    const { cookies } = await signedInStaff(s.ctx);
    const extra = { cookies, origin: STAGING_URL };
    const before = await snapshot();
    const saving = (body: unknown) =>
      callRoute(saveCase, { path: `/api/staff/test/answers/${ids.responseId}/test-case`, params: { responseId: ids.responseId }, body, ...extra });
    expect((await saving({ ...SAVE_BODY, confirmPretend: false })).json).toEqual({ error: { code: "bad_request", message: "Invalid request: confirmPretend." } });
    expect((await saving({ ...SAVE_BODY, title: "x".repeat(81) })).status).toBe(400);
    expect((await saving({ ...SAVE_BODY, expected: { safetyFlag: false, items: [{ code: "conversation.work_talk", polarity: "sideways" }] } })).status).toBe(400);
    const raw = await callRoute(saveCase, {
      path: `/api/staff/test/answers/${ids.responseId}/test-case`,
      params: { responseId: ids.responseId },
      rawBody: "{not json",
      headers: { "content-type": "application/json" },
      ...extra,
    });
    expect(raw.json).toEqual({ error: { code: "bad_request", message: "Request body must be JSON." } });

    const loading = (body: unknown) => callRoute(loadCases, { path: "/api/staff/test/cases", body, ...extra });
    expect((await loading({ ...LOAD_BODY, confirmMadeUp: false })).json).toEqual({ error: { code: "bad_request", message: "Invalid request: confirmMadeUp." } });
    expect((await loading({ ...LOAD_BODY, files: [] })).status).toBe(400);
    expect((await loading({ ...LOAD_BODY, files: [{ name: "chat-001.json" }] })).status).toBe(400);
    const tooBig = { ...LOAD_BODY, files: [{ name: "chat-001.json", text: "x".repeat(TEST_TOOLS.caseFiles.maxLoadBytes) }] };
    expect((await loading(tooBig)).status).toBe(413);

    const patch = await callRoute(updateCase, { method: "PATCH", path: `/api/staff/test/cases/${ids.caseId}`, params: { caseId: ids.caseId }, body: {}, ...extra });
    expect(patch.status).toBe(400);
    for (const body of [
      { model: "Not A Model!", effort: "low", caseId: null, confirmedAtMostUsd: 1 },
      { model: MODEL, effort: "extreme", caseId: null, confirmedAtMostUsd: 1 },
      { model: MODEL, effort: "low", caseId: "nope", confirmedAtMostUsd: 1 },
      { model: MODEL, effort: "low", caseId: null, confirmedAtMostUsd: -1 },
      { model: MODEL, effort: "low", caseId: null },
    ]) {
      expect((await callRoute(startRun, { path: "/api/staff/test/runs", body, ...extra })).status).toBe(400);
    }
    for (const bad of ["not-an-id", randomUUID()]) {
      expect((await callRoute(getRun, { path: `/api/staff/test/runs/${bad}`, params: { runId: bad }, ...extra })).status).toBe(404);
      expect((await callRoute(cancelRun, { method: "POST", path: `/api/staff/test/runs/${bad}/cancel`, params: { runId: bad }, ...extra })).status).toBe(404);
      expect((await callRoute(deleteCase, { method: "DELETE", path: `/api/staff/test/cases/${bad}`, params: { caseId: bad }, ...extra })).status).toBe(404);
      expect((await callRoute(updateCase, { method: "PATCH", path: `/api/staff/test/cases/${bad}`, params: { caseId: bad }, body: { title: "x" }, ...extra })).status).toBe(404);
      expect((await callRoute(saveCase, { path: `/api/staff/test/answers/${bad}/test-case`, params: { responseId: bad }, body: SAVE_BODY, ...extra })).status).toBe(404);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("serves staff: load written chats, a broken one refused and the others in, then load one again", async () => {
    const { cookies } = await signedInStaff(s.ctx);
    const load = async (...files: { name: string; text: string }[]) => {
      const res = await callRoute(loadCases, { path: "/api/staff/test/cases", body: { files, confirmMadeUp: true }, cookies, origin: STAGING_URL });
      expect(res.status, res.text).toBe(200);
      return res.json.files;
    };
    const [good, broken] = [LOAD_BODY.files[0]!, { name: "chat-002.json", text: "{" }];
    const files = await load(good, broken);
    expect(files).toEqual([
      { name: "chat-001.json", outcome: "added", caseId: expect.any(String), title: "Work talk" },
      { name: "chat-002.json", outcome: "refused", mistakes: ["It isn't valid JSON: it ends before it's complete."] },
    ]);
    expect(await load(good)).toEqual([{ ...files[0], outcome: "replaced" }]);
    // Every file refused is still an answer, not an error.
    expect(await load(broken)).toEqual([files[1]]);
    expect(await s.ctx.db.select().from(testCases)).toHaveLength(1);

    // As much as one load may hold, far over what other actions take: about 4 MB of files that aren't chats.
    const { perLoad, maxLoadBytes } = TEST_TOOLS.caseFiles;
    const text = "x".repeat(maxLoadBytes / perLoad - 50);
    expect(await load(...Array.from({ length: perLoad }, (_, i) => ({ name: `chat-${i}.json`, text })))).toHaveLength(perLoad);
  });

  it("serves staff: save a chat, change and run the case, poll and cancel the run, delete the case", async () => {
    const chat = await answerChat(s);
    const { staff, cookies } = await signedInStaff(s.ctx);
    const extra = { cookies, origin: STAGING_URL };

    const saved = await callRoute(saveCase, { path: `/api/staff/test/answers/${chat.responseId}/test-case`, params: { responseId: chat.responseId }, body: SAVE_BODY, ...extra });
    expect(saved.status).toBe(201);
    expect(saved.json).toEqual({ testCase: { id: expect.any(String) } });
    const caseId: string = saved.json.testCase.id;
    expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([expect.objectContaining({ staffId: staff.id, objectId: chat.interviewId })]);

    const patched = await callRoute(updateCase, { method: "PATCH", path: `/api/staff/test/cases/${caseId}`, params: { caseId }, body: { title: "Renamed", notes: "n" }, ...extra });
    expect(patched.status).toBe(200);
    expect(patched.json.testCase).toMatchObject({ id: caseId, title: "Renamed", expectedCount: 1, expectsSafetyFlag: false, lastResult: null });

    const started = await callRoute(startRun, { path: "/api/staff/test/runs", body: { model: MODEL, effort: "low", caseId, confirmedAtMostUsd: 1000 }, ...extra });
    expect(started.status).toBe(201);
    expect(started.json.run).toMatchObject({ model: MODEL, effort: "low", scope: "one", status: "queued", cases: 1, done: 0 });
    const runId: string = started.json.run.id;

    const again = await callRoute(startRun, { path: "/api/staff/test/runs", body: { model: MODEL, effort: "low", caseId: null, confirmedAtMostUsd: 1000 }, ...extra });
    expect(again.json).toEqual({ error: { code: "conflict", message: "A run is still going. Wait for it or cancel it." } });

    const polled = await callRoute(getRun, { path: `/api/staff/test/runs/${runId}`, params: { runId }, cookies });
    expect(polled.status).toBe(200);
    expect(polled.json.run).toMatchObject({ id: runId, status: "queued" });
    expect(polled.headers.get("cache-control")).toBe("no-store");
    // Polling reads no chat content, so it adds nothing to the access log.
    expect(await s.ctx.db.select().from(staffAccessLog)).toHaveLength(1);

    const cancelled = await callRoute(cancelRun, { method: "POST", path: `/api/staff/test/runs/${runId}/cancel`, params: { runId }, ...extra });
    expect(cancelled.status).toBe(200);
    expect(cancelled.json.run).toMatchObject({ id: runId, status: "cancelled", summary: { cancelled: 1 } });

    const deleted = await callRoute(deleteCase, { method: "DELETE", path: `/api/staff/test/cases/${caseId}`, params: { caseId }, ...extra });
    expect(deleted.status).toBe(204);
    expect(deleted.text).toBe("");
    expect(await s.ctx.db.select().from(testCases)).toEqual([]);
    expect(await s.ctx.db.select().from(testCaseRuns)).toEqual([]);
  });
});
