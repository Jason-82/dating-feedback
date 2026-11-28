import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/jobs/runner", () => ({
  runCronTick: vi.fn(async () => ({ scheduled: 1, claimed: 2, done: 2, retried: 0, failed: 0 })),
}));

import { GET, POST } from "@/app/api/cron/tick/route";
import { runCronTick } from "@/server/jobs/runner";
import { createTestContext, type TestContext } from "../../helpers/context";
import { callRoute, useContextForRoutes } from "../../helpers/http";

describe("POST /api/cron/tick", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
    useContextForRoutes(t.ctx);
  });
  beforeEach(async () => {
    await t.reset();
    vi.mocked(runCronTick).mockClear();
  });
  afterAll(async () => {
    await t.close();
  });

  it("runs due work with the right bearer secret and returns only counts", async () => {
    const res = await callRoute(POST, {
      method: "POST",
      path: "/api/cron/tick",
      headers: { authorization: "Bearer test-cron-secret" },
      origin: null,
    });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, scheduled: 1, claimed: 2, done: 2, retried: 0, failed: 0 });
    expect(runCronTick).toHaveBeenCalledTimes(1);
  });

  it("accepts GET for schedulers that only send GET", async () => {
    const res = await callRoute(GET, { path: "/api/cron/tick", headers: { authorization: "Bearer test-cron-secret" }, origin: null });
    expect(res.status).toBe(200);
  });

  it("refuses a missing or wrong secret without running anything", async () => {
    for (const authorization of [undefined, "Bearer nope", "test-cron-secret", "Basic test-cron-secret"]) {
      const res = await callRoute(POST, {
        method: "POST",
        path: "/api/cron/tick",
        headers: authorization ? { authorization } : {},
        origin: null,
      });
      expect(res.status).toBe(401);
    }
    expect(runCronTick).not.toHaveBeenCalled();
  });
});
