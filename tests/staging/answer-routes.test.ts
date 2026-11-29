import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { GET as getExperiments, POST as postExperiments } from "@/app/api/staff/test/answers/[responseId]/experiments/route.staging";
import { PUT as putGrade } from "@/app/api/staff/test/answers/[responseId]/grade/route.staging";
import type { TestGradeBody } from "@/lib/contracts";
import { createSession, SESSION_COOKIE, STAFF_SESSION_COOKIE } from "@/server/auth";
import { TEST_MODEL_CATALOG } from "@/server/config";
import { jobs, staffAccessLog, staffUsers, testExperiments, testGrades } from "@/server/db/schema";
import { createStagingTestContext, createTestContext, STAGING_URL, type StagingTestContext, type TestContext } from "../helpers/context";
import { callRoute, useContextForRoutes, type CallOptions } from "../helpers/http";
import { makeUser } from "../helpers/fixtures";
import { answerChat, extractionReply } from "./ai-support";
import { signedInStaff } from "./support";

/**
 * The answers inspector's API (/api/staff/test/answers/[responseId]/grade and .../experiments): 404
 * outside the test environment for everyone, before any other check; in the test environment, staff
 * only, with the Origin check on every change, and every body checked.
 */

type Params = { responseId: string };
type Extra = Pick<CallOptions<Params>, "cookies" | "origin">;

const GRADE: TestGradeBody = { marks: [], missed: [], expectedSafetyFlag: null, verdict: "good", interviewerRating: "natural", badQuestions: [], notes: "A note." };
const RUNS = { runs: [{ model: TEST_MODEL_CATALOG[0]!.id, effort: "low" }] };

function routesFor(responseId: string): [string, (extra: Extra) => ReturnType<typeof callRoute<Params>>][] {
  const path = (end: string) => `/api/staff/test/answers/${responseId}/${end}`;
  const params = { responseId };
  return [
    ["PUT grade", (extra) => callRoute(putGrade, { method: "PUT", path: path("grade"), body: GRADE, params, ...extra })],
    ["GET experiments", (extra) => callRoute(getExperiments, { path: path("experiments"), params, ...extra })],
    ["POST experiments", (extra) => callRoute(postExperiments, { method: "POST", path: path("experiments"), body: RUNS, params, ...extra })],
  ];
}

describe("the answers inspector's API outside the test environment", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset();
    useContextForRoutes(t.ctx);
  });
  afterAll(async () => {
    await t.close();
  });

  it("answers 404 to everyone, staff and cross-site callers included, and does nothing", async () => {
    const chat = await answerChat(t);
    const staff = await signedInStaff(t.ctx);
    const requester = await createSession(t.ctx, { userId: chat.userId });
    for (const [name, call] of routesFor(chat.responseId)) {
      for (const extra of [
        {},
        { cookies: staff.cookies },
        { cookies: { [SESSION_COOKIE]: requester.token } },
        { cookies: staff.cookies, origin: "https://evil.example" },
        { cookies: staff.cookies, origin: null },
      ] satisfies Extra[]) {
        const res = await call(extra);
        expect(res.status, name).toBe(404);
        expect(res.json, name).toEqual({ error: { code: "not_found", message: "Not found." } });
      }
    }
    expect(await t.ctx.db.select().from(testGrades)).toEqual([]);
    expect(await t.ctx.db.select().from(testExperiments)).toEqual([]);
    expect(await t.ctx.db.select().from(staffAccessLog)).toEqual([]);
    expect((await t.ctx.db.select().from(jobs)).filter((job) => job.kind === "run_test_extraction")).toEqual([]);
  });
});

describe("the answers inspector's API in the test environment", () => {
  let s: StagingTestContext;
  beforeAll(async () => {
    s = await createStagingTestContext();
  });
  beforeEach(async () => {
    await s.reset();
    useContextForRoutes(s.ctx);
    s.llm.setHandler("extraction_experiment", () => extractionReply());
  });
  afterAll(async () => {
    await s.close();
  });

  async function nothingWritten() {
    expect(await s.ctx.db.select().from(testGrades)).toEqual([]);
    expect(await s.ctx.db.select().from(testExperiments)).toEqual([]);
    expect((await s.ctx.db.select().from(jobs)).filter((job) => job.kind === "run_test_extraction")).toEqual([]);
  }

  it("refuses anyone but signed-in, active staff", async () => {
    const chat = await answerChat(s);
    const user = await makeUser(s.ctx);
    const requester = await createSession(s.ctx, { userId: user.id });
    const disabled = await signedInStaff(s.ctx);
    await s.ctx.db.update(staffUsers).set({ disabledAt: s.ctx.clock.now() }).where(eq(staffUsers.id, disabled.staff.id));
    for (const [name, call] of routesFor(chat.responseId)) {
      for (const cookies of [undefined, { [SESSION_COOKIE]: requester.token }, disabled.cookies, { [STAFF_SESSION_COOKIE]: "not-a-session" }]) {
        const res = await call({ cookies, origin: STAGING_URL });
        expect(res.status, name).toBe(401);
      }
    }
    await nothingWritten();
  });

  it("refuses a cross-site change, even from staff", async () => {
    const chat = await answerChat(s);
    const { cookies } = await signedInStaff(s.ctx);
    for (const [name, call] of routesFor(chat.responseId).filter(([name]) => !name.startsWith("GET"))) {
      for (const origin of ["https://evil.example", null]) {
        const res = await call({ cookies, origin });
        expect(res.status, name).toBe(403);
      }
    }
    await nothingWritten();
  });

  it("checks every body, naming the fields and never the values", async () => {
    const chat = await answerChat(s);
    const { cookies } = await signedInStaff(s.ctx);
    const params = { responseId: chat.responseId };
    const grade = (body: unknown) =>
      callRoute(putGrade, { method: "PUT", path: `/api/staff/test/answers/${chat.responseId}/grade`, body, params, cookies, origin: STAGING_URL });
    const rerun = (body: unknown) =>
      callRoute(postExperiments, { method: "POST", path: `/api/staff/test/answers/${chat.responseId}/experiments`, body, params, cookies, origin: STAGING_URL });

    const badVerdict = await grade({ ...GRADE, verdict: "secret-verdict-value" });
    expect(badVerdict.status).toBe(400);
    expect(badVerdict.json.error.message).toBe("Invalid request: verdict.");
    expect(badVerdict.text).not.toContain("secret-verdict-value");
    expect((await grade({ ...GRADE, notes: "x".repeat(5000) })).status).toBe(400);
    expect((await grade({ marks: [] })).status).toBe(400);
    expect((await callRoute(putGrade, { method: "PUT", path: "/x", rawBody: "not json", params, cookies, origin: STAGING_URL, headers: { "content-type": "application/json" } })).status).toBe(400);
    for (const body of [{ runs: [] }, { runs: [{ model: "Not A Model!", effort: "low" }] }, { runs: [{ model: TEST_MODEL_CATALOG[0]!.id, effort: "max" }] }, {}]) {
      expect((await rerun(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await rerun({ runs: [{ model: "some-other-model", effort: "low" }] })).json.error).toEqual({ code: "bad_request", message: "Pick one of the listed models." });
    await nothingWritten();
  });

  it("is not found for an answer that doesn't exist, or an id that isn't one", async () => {
    const { cookies } = await signedInStaff(s.ctx);
    for (const responseId of [randomUUID(), "not-an-id"]) {
      for (const [name, call] of routesFor(responseId)) {
        const res = await call({ cookies, origin: STAGING_URL });
        expect(res.status, `${name} ${responseId}`).toBe(404);
      }
    }
    await nothingWritten();
  });

  it("serves staff: saves a grade, queues re-runs with their job, and reports where they stand", async () => {
    const chat = await answerChat(s);
    const { cookies, staff } = await signedInStaff(s.ctx);
    const [grade, statuses, queued] = routesFor(chat.responseId).map(([, call]) => call);

    const saved = await grade!({ cookies, origin: STAGING_URL });
    expect(saved.status).toBe(200);
    expect(saved.json.grade).toMatchObject({ verdict: "good", interviewerRating: "natural", notes: "A note.", notesDeleted: false });
    expect(await s.ctx.db.select().from(testGrades)).toEqual([expect.objectContaining({ interviewId: chat.interviewId, gradedByStaffId: staff.id })]);

    expect((await statuses!({ cookies, origin: STAGING_URL })).json).toEqual({ experiments: [] });
    const started = await queued!({ cookies, origin: STAGING_URL });
    expect(started.status).toBe(200);
    expect(started.json.experiments).toEqual([expect.objectContaining({ model: TEST_MODEL_CATALOG[0]!.id, effort: "low", status: "queued" })]);
    expect((await s.ctx.db.select().from(jobs)).filter((job) => job.kind === "run_test_extraction")).toHaveLength(1);
    const polled = await statuses!({ cookies, origin: STAGING_URL });
    expect(polled.json).toEqual(started.json);
    // Polling reads no chat, so it writes no access-log row.
    expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([]);
  });
});
