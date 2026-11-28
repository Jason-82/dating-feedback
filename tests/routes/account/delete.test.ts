import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { DELETE } from "@/app/api/account/route";
import { createSession, SESSION_COOKIE } from "@/server/auth";
import { dates, users } from "@/server/db/schema";
import { createTestContext, type TestContext } from "../../helpers/context";
import { makeAnsweredLink, makeUser } from "../../helpers/fixtures";
import { callRoute, cookiesFrom, useContextForRoutes } from "../../helpers/http";

describe("DELETE /api/account", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
    useContextForRoutes(t.ctx);
  });
  beforeEach(async () => {
    await t.reset();
  });
  afterAll(async () => {
    await t.close();
  });

  async function signedIn() {
    const user = await makeUser(t.ctx);
    const { token } = await createSession(t.ctx, { userId: user.id });
    return { user, cookies: { [SESSION_COOKIE]: token } };
  }

  it("needs a session", async () => {
    const res = await callRoute(DELETE, { method: "DELETE", path: "/api/account", body: { confirm: true } });
    expect(res.status).toBe(401);
  });

  it("needs { confirm: true }", async () => {
    const { user, cookies } = await signedIn();
    const res = await callRoute(DELETE, { method: "DELETE", path: "/api/account", body: {}, cookies });
    expect(res.status).toBe(400);
    expect(await t.ctx.db.select().from(users).where(eq(users.id, user.id))).toHaveLength(1);
  });

  it("deletes the account and its data and clears the cookie", async () => {
    const { user, cookies } = await signedIn();
    await makeAnsweredLink(t.ctx, user.id, { items: [{ code: "positive.fun", polarity: "positive" }] });
    const res = await callRoute(DELETE, { method: "DELETE", path: "/api/account", body: { confirm: true }, cookies });
    expect(res.status).toBe(204);
    expect(await t.ctx.db.select().from(users).where(eq(users.id, user.id))).toHaveLength(0);
    expect(await t.ctx.db.select().from(dates).where(eq(dates.userId, user.id))).toHaveLength(0);
    const cleared = cookiesFrom(res.headers).raw.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    expect(cleared).toContain("Max-Age=0");
  });

  it("refuses a cross-origin request", async () => {
    const { cookies } = await signedIn();
    const res = await callRoute(DELETE, {
      method: "DELETE",
      path: "/api/account",
      body: { confirm: true },
      cookies,
      origin: "https://evil.example",
    });
    expect(res.status).toBe(403);
  });
});
