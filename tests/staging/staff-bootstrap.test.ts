import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import { claimDatabaseEnvironment, DatabaseEnvironmentMismatch, readDatabaseOwner } from "@/server/db/environment-marker";
import { staffUsers } from "@/server/db/schema";
import { addStagingStaff } from "@/server/staging";
import { createStagingTestContext, type StagingTestContext } from "../helpers/context";
import { makeStaff } from "../helpers/fixtures";

/**
 * On every deploy of the test environment, scripts/migrate.ts makes each STAFF_EMAILS address an
 * active admin when it has no staff account, and never changes or removes anyone. It does so only on
 * the test environment's own database, checked again right before.
 */

let t: StagingTestContext;
beforeAll(async () => {
  t = await createStagingTestContext({ now: "2026-11-20T10:00:00.000Z" });
});
beforeEach(async () => {
  await t.reset();
});
afterAll(async () => {
  await t.close();
});

async function staff() {
  return t.ctx.db
    .select({ email: staffUsers.email, role: staffUsers.role, disabledAt: staffUsers.disabledAt })
    .from(staffUsers)
    .orderBy(asc(staffUsers.email));
}

describe("the test environment's staff bootstrap", () => {
  it("adds each missing address as an active admin", async () => {
    expect(await addStagingStaff(t.ctx, ["founder@example.com", "ops@example.com"])).toBe(2);
    expect(await staff()).toEqual([
      { email: "founder@example.com", role: "admin", disabledAt: null },
      { email: "ops@example.com", role: "admin", disabledAt: null },
    ]);
  });

  it("leaves existing accounts exactly as they are, listed or not, and removes nobody", async () => {
    await makeStaff(t.ctx, { email: "founder@example.com", role: "moderator" });
    const disabled = await makeStaff(t.ctx, { email: "former@example.com", role: "admin" });
    await t.ctx.db.update(staffUsers).set({ disabledAt: t.ctx.clock.now() }).where(eq(staffUsers.id, disabled.id));
    await makeStaff(t.ctx, { email: "unlisted@example.com" });

    expect(await addStagingStaff(t.ctx, ["founder@example.com", "former@example.com", "new@example.com"])).toBe(1);
    expect(await staff()).toEqual([
      { email: "former@example.com", role: "admin", disabledAt: t.ctx.clock.now() },
      { email: "founder@example.com", role: "moderator", disabledAt: null },
      { email: "new@example.com", role: "admin", disabledAt: null },
      { email: "unlisted@example.com", role: "moderator", disabledAt: null },
    ]);
  });

  it("does nothing the second time, or with no addresses", async () => {
    expect(await addStagingStaff(t.ctx, ["founder@example.com"])).toBe(1);
    expect(await addStagingStaff(t.ctx, ["founder@example.com"])).toBe(0);
    expect(await addStagingStaff(t.ctx, [])).toBe(0);
    expect(await staff()).toHaveLength(1);
  });

  it("claims a database no environment has claimed for the test environment", async () => {
    expect(await readDatabaseOwner(t.ctx.db)).toBeNull();
    await addStagingStaff(t.ctx, ["founder@example.com"]);
    expect(await readDatabaseOwner(t.ctx.db)).toBe("staging");
  });

  it("adds nobody to a database production has claimed", async () => {
    await claimDatabaseEnvironment(t.ctx, "production");
    await makeStaff(t.ctx, { email: "moderator@example.com", role: "moderator" });
    await expect(addStagingStaff(t.ctx, ["founder@example.com", "moderator@example.com"])).rejects.toBeInstanceOf(DatabaseEnvironmentMismatch);
    expect(await staff()).toEqual([{ email: "moderator@example.com", role: "moderator", disabledAt: null }]);
    expect(t.logger.entries).toEqual([
      { level: "error", event: "database_environment_mismatch", fields: { app_env: "staging", database_env: "production" } },
    ]);
  });
});
