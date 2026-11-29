import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { AppEnv } from "@/server/config";
import { openDatabase } from "@/server/db/client";
import { checkDatabaseEnvironment, claimDatabaseEnvironment, DatabaseEnvironmentMismatch, readDatabaseOwner } from "@/server/db/environment-marker";
import { databaseEnvironment } from "@/server/db/schema";
import { createTestContext, type TestContext } from "../helpers/context";

/**
 * db/environment-marker.ts: the one row saying which deployed environment owns a database. Production
 * and the test environment claim an unclaimed one; every environment refuses one another claimed.
 */

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
});
beforeEach(async () => {
  await t.reset();
});
afterAll(async () => {
  await t.close();
});

const marker = () => ({ db: t.ctx.db, logger: t.logger });
const mismatchLog = (appEnv: AppEnv, databaseEnv: AppEnv) => ({
  level: "error",
  event: "database_environment_mismatch",
  fields: { app_env: appEnv, database_env: databaseEnv },
});

describe("the database's environment marker", () => {
  it("is absent on a fresh database, and on one whose migrations haven't made its table yet", async () => {
    expect(await readDatabaseOwner(t.ctx.db)).toBeNull();
    const unmigrated = await openDatabase({ databaseUrl: null, pgliteDataDir: "memory://" });
    try {
      expect(await readDatabaseOwner(unmigrated.db)).toBeNull();
      await checkDatabaseEnvironment({ db: unmigrated.db, logger: t.logger }, "staging");
    } finally {
      await unmigrated.close();
    }
  });

  for (const [env, other] of [
    ["production", "staging"],
    ["staging", "production"],
  ] as const) {
    it(`lets ${env} claim an unclaimed database, then use it again and again`, async () => {
      await claimDatabaseEnvironment(marker(), env);
      await claimDatabaseEnvironment(marker(), env);
      await checkDatabaseEnvironment(marker(), env);
      expect(await t.ctx.db.select().from(databaseEnvironment)).toEqual([{ id: 1, env }]);
      expect(t.logger.entries).toEqual([]);
    });

    it(`refuses ${other} on a database ${env} claimed, logging the two names and nothing else, and keeps the claim`, async () => {
      await claimDatabaseEnvironment(marker(), env);
      for (const attempt of [claimDatabaseEnvironment, checkDatabaseEnvironment]) {
        await expect(attempt(marker(), other)).rejects.toMatchObject({
          name: "DatabaseEnvironmentMismatch",
          appEnv: other,
          databaseEnv: env,
          message: `This database belongs to ${env}, so ${other} won't use it. Check the database URL.`,
        });
      }
      expect(t.logger.entries).toEqual([mismatchLog(other, env), mismatchLog(other, env)]);
      expect(await readDatabaseOwner(t.ctx.db)).toBe(env);
    });
  }

  it("is never claimed by development or test, which use an unclaimed database and refuse a claimed one", async () => {
    for (const env of ["development", "test"] as const) {
      await claimDatabaseEnvironment(marker(), env);
      await checkDatabaseEnvironment(marker(), env);
    }
    expect(await readDatabaseOwner(t.ctx.db)).toBeNull();

    await claimDatabaseEnvironment(marker(), "production");
    for (const env of ["development", "test"] as const) {
      await expect(claimDatabaseEnvironment(marker(), env)).rejects.toBeInstanceOf(DatabaseEnvironmentMismatch);
      await expect(checkDatabaseEnvironment(marker(), env)).rejects.toBeInstanceOf(DatabaseEnvironmentMismatch);
    }
  });

  it("only reads a database another environment has claimed: no insert is even tried there", async () => {
    await claimDatabaseEnvironment(marker(), "production");
    let inserts = 0;
    const watched = new Proxy(t.ctx.db, {
      get(target, property, receiver) {
        if (property === "insert") inserts += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    await expect(claimDatabaseEnvironment({ db: watched, logger: t.logger }, "staging")).rejects.toBeInstanceOf(DatabaseEnvironmentMismatch);
    await claimDatabaseEnvironment({ db: watched, logger: t.logger }, "production");
    expect(inserts).toBe(0);
  });

  it("lets only one of two claims made at once win", async () => {
    const results = await Promise.allSettled([claimDatabaseEnvironment(marker(), "production"), claimDatabaseEnvironment(marker(), "staging")]);
    const owner = await readDatabaseOwner(t.ctx.db);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ databaseEnv: owner });
  });

  it("holds one row at most, naming production or staging only", async () => {
    await claimDatabaseEnvironment(marker(), "staging");
    for (const statement of [
      "insert into database_environment (id, env) values (2, 'production')",
      "insert into database_environment (id, env) values (1, 'production')",
      "update database_environment set env = 'development'",
    ]) {
      await expect(t.ctx.db.execute(sql.raw(statement))).rejects.toThrow();
    }
    expect(await t.ctx.db.select().from(databaseEnvironment)).toEqual([{ id: 1, env: "staging" }]);
  });
});
