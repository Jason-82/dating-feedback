import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { asc } from "drizzle-orm";
import { migrateDatabase, openDatabase, type Db } from "@/server/db/client";
import { claimDatabaseEnvironment, readDatabaseOwner } from "@/server/db/environment-marker";
import { staffUsers } from "@/server/db/schema";
import { createMemoryLogger } from "@/server/logger";

/**
 * scripts/migrate.ts and scripts/staff-add.ts and whose database it is (db/environment-marker.ts), on
 * an embedded database kept in a directory, as `npm run db:migrate` uses locally. (Production and the
 * test environment migrate Postgres only, which no test reaches; tests/staging/own-database.test.ts
 * covers their claim and refusal.)
 */

const ROOT = process.cwd();
const tsx = path.join(ROOT, "node_modules", ".bin", "tsx");
const run = promisify(execFile);

/** Runs a script with only these variables (and what a shell needs), no NODE_ENV, as from a terminal. */
async function script(name: string, args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(tsx, [path.join("scripts", name), ...args], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env } as unknown as NodeJS.ProcessEnv,
      timeout: 60_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failed.code ?? -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

let dataDir: string;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "dating-feedback-scripts-"));
  dataDir = path.join(dir, "db");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function withDatabase<T>(work: (db: Db) => Promise<T>): Promise<T> {
  const handle = await openDatabase({ databaseUrl: null, pgliteDataDir: dataDir });
  try {
    await migrateDatabase(handle);
    return await work(handle.db);
  } finally {
    await handle.close();
  }
}

const claimFor = (env: "production" | "staging") => withDatabase((db) => claimDatabaseEnvironment({ db, logger: createMemoryLogger() }, env));

describe("scripts/migrate.ts in development", () => {
  it("migrates a database no environment has claimed, and doesn't claim it", async () => {
    const result = await script("migrate.ts", [], { PGLITE_DATA_DIR: dataDir });
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toContain("Migrations applied (pglite).");
    expect(await withDatabase(readDatabaseOwner)).toBeNull();
  }, 90_000);

  it("refuses one production has claimed before migrating anything, naming both environments", async () => {
    await claimFor("production");
    const result = await script("migrate.ts", [], { PGLITE_DATA_DIR: dataDir });
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("Migrations applied");
    expect(result.stderr).toContain("Migration failed: This database belongs to production, so development won't use it. Check the database URL.");
    expect(result.stderr).toContain('"event":"database_environment_mismatch","at"');
    expect(await withDatabase(readDatabaseOwner)).toBe("production");
  }, 90_000);
});

describe("scripts/staff-add.ts", () => {
  it("adds staff only where APP_ENV names the environment that claimed the database", async () => {
    await claimFor("staging");
    const refused = await script("staff-add.ts", ["ops@example.com"], { PGLITE_DATA_DIR: dataDir });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("Failed: This database belongs to staging, so development won't use it.");

    const added = await script("staff-add.ts", ["ops@example.com", "admin"], { APP_ENV: "staging", PGLITE_DATA_DIR: dataDir });
    expect(added).toMatchObject({ code: 0 });
    expect(added.stdout).toContain("Staff member ops@example.com (admin) is set up in the staging database.");
    const staff = await withDatabase((db) => db.select({ email: staffUsers.email, role: staffUsers.role }).from(staffUsers).orderBy(asc(staffUsers.email)));
    expect(staff).toEqual([{ email: "ops@example.com", role: "admin" }]);
  }, 90_000);
});
