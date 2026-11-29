import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@/server/config";
import { serverEnv } from "../../e2e/run.mjs";

/**
 * e2e/run.mjs promises a throwaway embedded database. `next start` loads .env.local, filling in only
 * the variables its process doesn't have, and a .env.local from `vercel env pull` can hold the
 * Supabase integration's URLs and VERCEL=1. Each test replays that: Next's own env loader over such
 * a .env.local, with the server's environment, then the app's config over what it leaves.
 */

const SUPABASE = "postgres://postgres.abcdefgh:pw@aws-0-us-east-2.pooler.supabase.com:6543/postgres?sslmode=require&supa=base-pooler.x";
const SUPABASE_SESSION = SUPABASE.replace(":6543", ":5432");
const NEXT_ENV = createRequire(import.meta.url).resolve("@next/env");
const APP_URL = "http://localhost:3311";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "dating-feedback-next-env-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeEnvLocal(lines: Record<string, string>): void {
  writeFileSync(path.join(dir, ".env.local"), Object.entries(lines).map(([name, value]) => `${name}="${value}"`).join("\n"));
}

/** process.env after Next's loader ran in `dir` as `next start` runs it (NODE_ENV=production), starting from `env`. */
function afterNextLoadsEnv(env: Record<string, string | undefined>): Record<string, string> {
  const script = `
    require(${JSON.stringify(NEXT_ENV)}).loadEnvConfig(${JSON.stringify(dir)}, false);
    process.stdout.write(JSON.stringify(process.env));`;
  const output = execFileSync(process.execPath, ["-e", script], { env: { ...env, NODE_ENV: "production" } as NodeJS.ProcessEnv });
  return JSON.parse(output.toString()) as Record<string, string>;
}

describe("the e2e server's database, with a .env.local from `vercel env pull`", () => {
  it("is the embedded one even under the environment e2e used to give, now that development reads no integration URL", () => {
    // The verifiers' case: before, this ran the e2e server's job queue on the real database.
    writeEnvLocal({ POSTGRES_URL: SUPABASE, POSTGRES_URL_NON_POOLING: SUPABASE_SESSION });
    const before = { PATH: process.env.PATH, APP_ENV: "development", APP_URL, PGLITE_DATA_DIR: path.join(dir, "db"), RUN_JOBS_IN_PROCESS: "true", DATABASE_URL: "", ANTHROPIC_API_KEY: "" };
    const loaded = afterNextLoadsEnv(before);
    expect(loaded.POSTGRES_URL).toBe(SUPABASE);
    expect(loadConfig(loaded)).toMatchObject({ databaseUrl: null, databaseMigrationUrl: null, runJobsInProcess: true, llm: { provider: "fake" } });
  });

  it("is the embedded one under the environment e2e gives now, which empties every database variable and VERCEL", () => {
    // Pulled from the production project: its email provider, model and key ring come along too.
    writeEnvLocal({
      DATABASE_URL: SUPABASE,
      DATABASE_MIGRATION_URL: SUPABASE_SESSION,
      POSTGRES_URL: SUPABASE,
      POSTGRES_URL_NON_POOLING: SUPABASE_SESSION,
      VERCEL: "1",
      VERCEL_ENV: "development",
      EMAIL_PROVIDER: "resend",
      RESEND_API_KEY: "re_from_the_production_project",
      LLM_PROVIDER: "anthropic",
      ANTHROPIC_API_KEY: "sk-ant-from-the-production-project",
      FIELD_ENCRYPTION_KEYS: `prod:${Buffer.alloc(32, 7).toString("base64")}`,
    });
    const loaded = afterNextLoadsEnv(serverEnv({ PATH: process.env.PATH }, { appUrl: APP_URL, dataDir: dir }));
    for (const name of ["DATABASE_URL", "DATABASE_MIGRATION_URL", "POSTGRES_URL", "POSTGRES_URL_NON_POOLING", "VERCEL"]) expect(loaded[name]).toBe("");

    const config = loadConfig(loaded);
    expect(config).toMatchObject({
      env: "development",
      databaseUrl: null,
      databaseMigrationUrl: null,
      pgliteDataDir: path.join(dir, "db"),
      runJobsInProcess: true,
      llm: { provider: "fake" },
      email: { provider: "console" },
    });
    expect(config.fieldKeys[0]?.kid).toBe("dev");
  });

  it("would refuse to start at all if VERCEL=1 got through, rather than run without its jobs", () => {
    writeEnvLocal({ POSTGRES_URL: SUPABASE, VERCEL: "1" });
    const leaky = { ...serverEnv({ PATH: process.env.PATH }, { appUrl: APP_URL, dataDir: dir }), VERCEL: undefined };
    expect(() => loadConfig(afterNextLoadsEnv(leaky))).toThrow("DATABASE_URL is required on Vercel");
  });
});
