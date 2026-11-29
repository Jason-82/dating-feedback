import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { GET as getExport } from "@/app/api/staff/test/export/route.staging";
import { maxDuration as checkMaxDuration, POST as postModelCheck } from "@/app/api/staff/test/model-check/route.staging";
import { maxDuration as exportMaxDuration } from "@/app/api/staff/test/export/route.staging";
import { createSession, SESSION_COOKIE, STAFF_SESSION_COOKIE } from "@/server/auth";
import { TEST_MODEL_CATALOG } from "@/server/config";
import { llmCallCounters, staffAccessLog, staffUsers, testLlmCalls } from "@/server/db/schema";
import { createStagingTestContext, createTestContext, STAGING_URL, type StagingTestContext, type TestContext } from "../helpers/context";
import { callRoute, useContextForRoutes, type CallOptions } from "../helpers/http";
import { makeUser } from "../helpers/fixtures";
import { answerChat } from "./ai-support";
import { signedInStaff } from "./support";

/**
 * The test panel's AI routes (/api/staff/test/model-check and /api/staff/test/export): 404 outside the
 * test environment for everyone, before any other check; in the test environment, staff only, with
 * the Origin check on the check (it makes a model call), and every body and query checked.
 */

type Extra = Pick<CallOptions<Record<string, never>>, "cookies" | "origin">;
const MODEL = TEST_MODEL_CATALOG[0]!.id;

const ROUTES: [string, (extra: Extra) => ReturnType<typeof callRoute>][] = [
  ["POST model-check", (extra) => callRoute(postModelCheck, { method: "POST", path: "/api/staff/test/model-check", body: { model: MODEL }, ...extra })],
  ["GET export", (extra) => callRoute(getExport, { path: "/api/staff/test/export?kind=answers&page=1", ...extra })],
];

it("gives the host a minute for each: the check's one call and one part's reads finish well inside it", () => {
  expect(checkMaxDuration).toBe(60);
  expect(exportMaxDuration).toBe(60);
});

describe("the test panel's AI routes outside the test environment", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset();
    useContextForRoutes(t.ctx);
    t.llm.setHandler("model_check", () => '{"ok":true}');
  });
  afterAll(async () => {
    await t.close();
  });

  it.each(ROUTES)("%s answers 404 to everyone, staff and cross-site callers included, and does nothing", async (_name, call) => {
    const chat = await answerChat(t);
    const staff = await signedInStaff(t.ctx);
    const requester = await createSession(t.ctx, { userId: chat.userId });
    t.llm.calls.length = 0;
    for (const extra of [
      {},
      { cookies: staff.cookies },
      { cookies: { [SESSION_COOKIE]: requester.token } },
      { cookies: staff.cookies, origin: "https://evil.example" },
      { cookies: staff.cookies, origin: null },
    ] satisfies Extra[]) {
      const res = await call(extra);
      expect(res.status).toBe(404);
      expect(res.json).toEqual({ error: { code: "not_found", message: "Not found." } });
    }
    expect(t.llm.calls).toEqual([]);
    expect(await t.ctx.db.select().from(testLlmCalls)).toEqual([]);
    expect(await t.ctx.db.select().from(staffAccessLog)).toEqual([]);
  });
});

describe("the test panel's AI routes in the test environment", () => {
  let s: StagingTestContext;
  beforeAll(async () => {
    s = await createStagingTestContext();
  });
  beforeEach(async () => {
    await s.reset();
    useContextForRoutes(s.ctx);
    s.llm.setHandler("model_check", () => '{"ok":true}');
  });
  afterAll(async () => {
    await s.close();
  });

  async function nothingDone() {
    expect(s.llm.calls).toEqual([]);
    expect(await s.ctx.db.select().from(testLlmCalls)).toEqual([]);
    expect(await s.ctx.db.select().from(llmCallCounters)).toEqual([]);
    expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([]);
  }

  it.each(ROUTES)("%s refuses anyone but signed-in, active staff", async (_name, call) => {
    const user = await makeUser(s.ctx);
    const requester = await createSession(s.ctx, { userId: user.id });
    const disabled = await signedInStaff(s.ctx);
    await s.ctx.db.update(staffUsers).set({ disabledAt: s.ctx.clock.now() }).where(eq(staffUsers.id, disabled.staff.id));
    for (const cookies of [undefined, { [SESSION_COOKIE]: requester.token }, disabled.cookies, { [STAFF_SESSION_COOKIE]: "not-a-session" }]) {
      const res = await call({ cookies, origin: STAGING_URL });
      expect(res.status).toBe(401);
    }
    await nothingDone();
  });

  it("refuses a cross-site check, even from staff", async () => {
    const { cookies } = await signedInStaff(s.ctx);
    for (const origin of ["https://evil.example", null]) {
      const res = await ROUTES[0]![1]({ cookies, origin });
      expect(res.status).toBe(403);
    }
    await nothingDone();
  });

  it("refuses a download another site started, before reading anything, and serves the panel's own link", async () => {
    const { cookies } = await signedInStaff(s.ctx);
    await answerChat(s);
    // A top-level navigation carries no Origin; the browser's Sec-Fetch-Site says where it came from.
    const download = (site: string | null) =>
      callRoute(getExport, { path: "/api/staff/test/export?kind=answers&page=1", cookies, origin: null, headers: site ? { "sec-fetch-site": site } : {} });
    for (const site of ["cross-site", "same-site"]) {
      const res = await download(site);
      expect(res.status, site).toBe(403);
      expect(res.json.error.code, site).toBe("forbidden");
      expect(res.headers.get("content-disposition"), site).toBeNull();
    }
    expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([]);
    // The panel's link, an address typed in, and a client that doesn't say.
    for (const site of ["same-origin", "none", null]) expect((await download(site)).status, String(site)).toBe(200);
    expect(await s.ctx.db.select().from(staffAccessLog)).toHaveLength(3);
  });

  it("checks the body and the query, naming the fields and never the values", async () => {
    const { cookies } = await signedInStaff(s.ctx);
    const check = (body: unknown) => callRoute(postModelCheck, { method: "POST", path: "/api/staff/test/model-check", body, cookies, origin: STAGING_URL });
    const bad = await check({ model: "Not A Model! secret-value" });
    expect(bad.status).toBe(400);
    expect(bad.json.error.message).toBe("Invalid request: model.");
    expect(bad.text).not.toContain("secret-value");
    expect((await check({})).status).toBe(400);
    expect((await check({ model: "some-unlisted-model" })).json.error).toEqual({ code: "bad_request", message: "Pick one of the listed models." });

    const part = (query: string) => callRoute(getExport, { path: `/api/staff/test/export${query}`, cookies, origin: STAGING_URL });
    for (const query of ["", "?kind=answers", "?page=1", "?kind=secrets&page=1", "?kind=answers&page=-1", "?kind=answers&page=1.5", "?kind=answers&page=5000"]) {
      const res = await part(query);
      expect(res.status, query).toBe(400);
      expect(res.json.error.code, query).toBe("bad_request");
    }
    expect((await part("?kind=answers&page=2")).status).toBe(404);
    await nothingDone();
  });

  it("serves staff: one check with its result and the status, and a part as a file to save", async () => {
    const { cookies } = await signedInStaff(s.ctx);
    const checked = await ROUTES[0]![1]({ cookies, origin: STAGING_URL });
    expect(checked.status).toBe(200);
    expect(checked.json.call).toMatchObject({ purpose: "model_check", model: MODEL, outcome: "ok" });
    expect(checked.json.status.headline.code).toBe("ok");
    expect(s.llm.calls).toHaveLength(1);
    // The check reads no chat.
    expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([]);

    const part = await ROUTES[1]![1]({ cookies, origin: STAGING_URL });
    expect(part.status).toBe(200);
    expect(part.headers.get("content-disposition")).toMatch(/^attachment; filename="test-data-answers-\d{4}-\d{2}-\d{2}-1\.json"$/);
    expect(part.json).toMatchObject({ format: "date-feedback-test-data", kind: "answers", page: 1, answers: [] });
    expect(part.json.modelCalls).toEqual([expect.objectContaining({ purpose: "model_check" })]);
    expect(await s.ctx.db.select().from(staffAccessLog)).toHaveLength(1);
  });
});
