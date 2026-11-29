import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeClock } from "@/server/clock";
import { loadConfig, type AppConfig } from "@/server/config";
import { createAppContext, type AppContext } from "@/server/context";
import { migrateDatabase, openDatabase, type DbHandle } from "@/server/db/client";
import { claimDatabaseEnvironment, DatabaseEnvironmentMismatch, readDatabaseOwner } from "@/server/db/environment-marker";
import { staffUsers, users } from "@/server/db/schema";
import { createMemoryEmailSender } from "@/server/email/dev";
import { createFakeLlm } from "@/server/llm/fake";
import { createMemoryLogger } from "@/server/logger";
import { addStagingStaff, OffsetClock, resetTestEnvironment } from "@/server/staging";
import { STAGING_ENV, STAGING_PASSCODE, truncateAll } from "../helpers/context";
import { makeStaff, makeUser } from "../helpers/fixtures";

/**
 * The test environment runs on its own database only (db/environment-marker.ts). Pointed at
 * production's, it would make its staff admins there, claim production's jobs, run its reports early
 * on a jump, and empty it on a reset. Production and the test environment claim an unclaimed
 * database when they first start on it; then each refuses the other's, at start, and the test
 * environment's reset and staff bootstrap check again before they act.
 *
 * Every Postgres URL opens one in-memory database here (`shared`): one Postgres that two deployments'
 * variables both name. The embedded database opens as usual.
 */
const shared = vi.hoisted(() => ({ handle: null as DbHandle | null, closes: 0 }));
vi.mock("@/server/db/client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/db/client")>();
  return {
    ...original,
    openDatabase: async (options: Parameters<typeof original.openDatabase>[0]): Promise<DbHandle> => {
      if (!options.databaseUrl) return original.openDatabase(options);
      return {
        db: shared.handle!.db,
        kind: "pg",
        close: async () => {
          shared.closes += 1;
        },
      };
    },
  };
});

const PRODUCTION_ENV = {
  APP_ENV: "production",
  APP_URL: "https://feedback.example.com",
  DATABASE_URL: "postgres://app:pw@db.example.com:5432/app",
  FIELD_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 1).toString("base64")}`,
  ANTHROPIC_API_KEY: "sk-test-never-called",
  EMAIL_PROVIDER: "resend",
  RESEND_API_KEY: "re-test-never-called",
  CRON_SECRET: "cron-test",
};
const productionConfig = loadConfig(PRODUCTION_ENV);
const stagingConfig = loadConfig(STAGING_ENV);
const clock = new FakeClock("2026-11-20T10:00:00.000Z");
const db = () => shared.handle!.db;

/** An app instance starting on the shared database, as getAppContext starts one for a request, page or cron tick. */
function start(config: AppConfig, logger = createMemoryLogger()): Promise<AppContext> {
  return createAppContext(config, { clock, llm: createFakeLlm(), email: config.staging ? undefined : createMemoryEmailSender(), logger });
}

beforeAll(async () => {
  shared.handle = await openDatabase({ databaseUrl: null, pgliteDataDir: "memory://" });
  await migrateDatabase(shared.handle);
});
beforeEach(async () => {
  await truncateAll(db());
  shared.closes = 0;
});
afterAll(async () => {
  await shared.handle?.close();
});

describe("the test environment pointed at production's database", () => {
  it("refuses to start, to add its staff and to reset, and changes nothing there", async () => {
    const production = await start(productionConfig);
    expect(await readDatabaseOwner(db())).toBe("production");
    await makeUser(production);
    await makeUser(production);
    const realStaff = await makeStaff(production, { email: "moderator@example.com" });

    // At start, so no request, page, cron tick or jump is ever served from it.
    const logger = createMemoryLogger();
    await expect(start(stagingConfig, logger)).rejects.toBeInstanceOf(DatabaseEnvironmentMismatch);
    expect(logger.entries).toEqual([
      { level: "error", event: "database_environment_mismatch", fields: { app_env: "staging", database_env: "production" } },
      { level: "error", event: "app_start_failed", fields: { step: "database", error_name: "DatabaseEnvironmentMismatch" } },
    ]);
    expect(shared.closes).toBe(1);

    // The verifiers' context: the test environment's config over production's database handle.
    const staging: AppContext = { ...production, config: stagingConfig, clock: new OffsetClock(db(), clock), logger };
    await expect(addStagingStaff(staging, stagingConfig.staging!.staffEmails)).rejects.toBeInstanceOf(DatabaseEnvironmentMismatch);
    await expect(resetTestEnvironment(staging, { passcode: STAGING_PASSCODE, staffId: realStaff.id })).rejects.toBeInstanceOf(DatabaseEnvironmentMismatch);

    expect((await db().select().from(staffUsers)).map((row) => [row.email, row.role])).toEqual([["moderator@example.com", "moderator"]]);
    expect(await db().select().from(users)).toHaveLength(2);
    expect(await readDatabaseOwner(db())).toBe("production");
  });
});

describe("a deployment on its own database", () => {
  it("claims a fresh one for the test environment at start, which then works: staff added, a reset done, the claim kept", async () => {
    const staging = await start(stagingConfig);
    expect(await readDatabaseOwner(db())).toBe("staging");
    expect(await addStagingStaff(staging, stagingConfig.staging!.staffEmails)).toBe(1);
    const [founder] = await db().select().from(staffUsers);
    await makeUser(staging);

    await resetTestEnvironment(staging, { passcode: STAGING_PASSCODE, staffId: founder!.id });
    expect(await db().select().from(users)).toEqual([]);
    expect(await readDatabaseOwner(db())).toBe("staging");
    expect((await start(stagingConfig)).dbKind).toBe("pg");
  });

  it("claims a fresh one for production the same way, and then production refuses the test environment's", async () => {
    await start(productionConfig);
    expect(await readDatabaseOwner(db())).toBe("production");
    expect((await start(productionConfig)).dbKind).toBe("pg");

    await truncateAll(db());
    await start(stagingConfig);
    const logger = createMemoryLogger();
    await expect(start(productionConfig, logger)).rejects.toMatchObject({ appEnv: "production", databaseEnv: "staging" });
    expect(logger.entries).toEqual([
      { level: "error", event: "database_environment_mismatch", fields: { app_env: "production", database_env: "staging" } },
      { level: "error", event: "app_start_failed", fields: { step: "database", error_name: "DatabaseEnvironmentMismatch" } },
    ]);
  });

  it("lets development use an unclaimed Postgres without claiming it, and refuses a claimed one", async () => {
    const development = loadConfig({ APP_ENV: "development", DATABASE_URL: "postgres://app:app@localhost:5432/app" });
    await start(development);
    expect(await readDatabaseOwner(db())).toBeNull();

    await claimDatabaseEnvironment({ db: db(), logger: createMemoryLogger() }, "production");
    await expect(start(development)).rejects.toMatchObject({ appEnv: "development", databaseEnv: "production" });
  });
});

describe("the embedded database", () => {
  it("is neither claimed nor checked in development and test, whatever it holds", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dating-feedback-marker-"));
    try {
      const pgliteDataDir = path.join(dir, "db");
      const marked = await openDatabase({ databaseUrl: null, pgliteDataDir });
      await migrateDatabase(marked);
      await claimDatabaseEnvironment({ db: marked.db, logger: createMemoryLogger() }, "production");
      await marked.close();

      for (const APP_ENV of ["development", "test"]) {
        const ctx = await createAppContext(loadConfig({ APP_ENV, PGLITE_DATA_DIR: pgliteDataDir }), { clock, llm: createFakeLlm(), logger: createMemoryLogger() });
        try {
          expect(ctx.dbKind).toBe("pglite");
        } finally {
          await ctx.close();
        }
      }
      const fresh = await createAppContext(loadConfig({ APP_ENV: "test", PGLITE_DATA_DIR: "memory://" }), { clock, llm: createFakeLlm() });
      try {
        expect(await readDatabaseOwner(fresh.db)).toBeNull();
      } finally {
        await fresh.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Four embedded databases boot here, two from disk, with two full migrations: CPU-bound work that
    // takes far longer than the default limit while the rest of the suite runs alongside.
  }, 120_000);
});
