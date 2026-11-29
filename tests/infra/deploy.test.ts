import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { maxDuration as cronTickMaxDuration } from "@/app/api/cron/tick/route";
import { maxDuration as interviewEndMaxDuration } from "@/app/api/r/[token]/interview/end/route";
import { maxDuration as interviewMessageMaxDuration } from "@/app/api/r/[token]/interview/message/route";
import { maxDuration as interviewStartMaxDuration } from "@/app/api/r/[token]/interview/route";
import { maxDuration as testClockMaxDuration } from "@/app/api/staff/test/clock/route.staging";
import { maxDuration as testJobsMaxDuration } from "@/app/api/staff/test/jobs/route.staging";
import { MAX_INTERVIEW_TIMEOUT_MS } from "@/server/config";
import { EXTRACTION_ATTEMPTS } from "@/server/extraction/extract";
import { EXTRACTION_TIMEOUT_MS } from "@/server/extraction/prompt";
import { CRON_TICK_LIMITS } from "@/server/jobs/limits";
import { JOB_TIMEOUT_MS } from "@/server/jobs/runner";
import { RUN_NOW_LIMITS } from "@/server/staging";

/** How the app is deployed on Vercel (vercel.json, package.json, the routes' time limits, scripts/migrate.ts). */

const ROOT = process.cwd();
const readJsonFile = (name: string) => JSON.parse(readFileSync(path.join(ROOT, name), "utf8")) as Record<string, unknown>;

/** Time kept back for the database work around a job's model calls, and for answering after a run's last job. */
const MARGIN_MS = 10_000;

describe("deploying to Vercel", () => {
  it("builds by checking the settings, then migrating, in Cleveland, next to the database in Ohio, and calls the job tick every minute", () => {
    expect(readJsonFile("vercel.json")).toMatchObject({
      buildCommand: "npm run vercel-build",
      regions: ["cle1"],
      crons: [{ path: "/api/cron/tick", schedule: "* * * * *" }],
    });
    // `&&`: a setting the app would refuse, or a failed migration, fails the build, so the previous deployment stays live.
    expect((readJsonFile("package.json").scripts as Record<string, string>)["vercel-build"]).toBe(
      "tsx scripts/check-config.ts && tsx scripts/migrate.ts && next build",
    );
  });

  it("gives the job tick 300 seconds and the interview routes 60, and keeps the tick's own budget and a turn's model time under those", () => {
    expect(cronTickMaxDuration).toBe(300);
    for (const seconds of [interviewStartMaxDuration, interviewMessageMaxDuration, interviewEndMaxDuration]) {
      expect(seconds).toBe(60);
    }
    expect(CRON_TICK_LIMITS.maxMs).toBeLessThan(CRON_TICK_LIMITS.deadlineMs);
    expect(CRON_TICK_LIMITS.deadlineMs + MARGIN_MS).toBeLessThanOrEqual(cronTickMaxDuration * 1000);
    // Two attempts per turn, each cut off at its timeout.
    expect(2 * MAX_INTERVIEW_TIMEOUT_MS).toBeLessThan(interviewMessageMaxDuration * 1000);
  });

  it("leaves an extraction the tick claims at its last moment time for both its model attempts", () => {
    const leftForLastClaim = CRON_TICK_LIMITS.deadlineMs - CRON_TICK_LIMITS.maxMs;
    expect(EXTRACTION_ATTEMPTS * EXTRACTION_TIMEOUT_MS + MARGIN_MS).toBeLessThanOrEqual(leftForLastClaim);
    // The worker process has no tick: there a job gets its own time limit, which fits them too.
    expect(EXTRACTION_ATTEMPTS * EXTRACTION_TIMEOUT_MS + MARGIN_MS).toBeLessThanOrEqual(JOB_TIMEOUT_MS);
  });

  it("gives the test panel's jump and run-now routes a tick's 300 seconds, with their run of due work inside that", () => {
    expect(testClockMaxDuration).toBe(300);
    expect(testJobsMaxDuration).toBe(300);
    // The same limits as a tick, so whatever finishes in a tick finishes here.
    expect(RUN_NOW_LIMITS).toEqual({ maxMs: CRON_TICK_LIMITS.maxMs, deadlineMs: CRON_TICK_LIMITS.deadlineMs });
    for (const seconds of [testClockMaxDuration, testJobsMaxDuration]) {
      expect(RUN_NOW_LIMITS.deadlineMs + MARGIN_MS).toBeLessThanOrEqual(seconds * 1000);
    }
  });

  describe("scripts/migrate.ts", () => {
    const run = promisify(execFile);
    const tsx = path.join(ROOT, "node_modules", ".bin", "tsx");
    /** Runs the script with only these variables (and what a shell needs), as a build machine would. */
    async function migrate(env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
      try {
        const { stdout, stderr } = await run(tsx, ["scripts/migrate.ts"], {
          cwd: ROOT,
          // No NODE_ENV, as on a build machine (Next's types require one in ProcessEnv).
          env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env } as unknown as NodeJS.ProcessEnv,
          timeout: 60_000,
        });
        return { code: 0, stdout, stderr };
      } catch (error) {
        const failed = error as { code?: number; stdout?: string; stderr?: string };
        return { code: failed.code ?? -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
      }
    }

    it("fails, failing the build, on Vercel when no database URL is set, rather than migrating a throwaway database", async () => {
      const result = await migrate({ VERCEL: "1" });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("No database to migrate");
    }, 90_000);

    it("fails in the test environment with no database URL, as in production, even off Vercel", async () => {
      const envs: Record<string, string>[] = [{ APP_ENV: "staging", STAFF_EMAILS: "founder@example.com" }, { APP_ENV: "production" }];
      for (const env of envs) {
        const result = await migrate(env);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("No database to migrate");
      }
    }, 90_000);

    it("refuses a malformed STAFF_EMAILS in the test environment before touching the database", async () => {
      const result = await migrate({ APP_ENV: "staging", STAFF_EMAILS: "founder@example.com, not-an-address", DATABASE_URL: "postgres://x:y@db.invalid:5432/app" });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("STAFF_EMAILS must be a comma-separated list of email addresses");
      expect(result.stderr).not.toContain("not-an-address");
    }, 90_000);

    it("still migrates the embedded database locally (npm run db:migrate)", async () => {
      const result = await migrate({ PGLITE_DATA_DIR: "memory://" });
      expect(result).toMatchObject({ code: 0 });
      expect(result.stdout).toContain("Migrations applied (pglite).");
    }, 90_000);
  });

  describe("scripts/check-config.ts", () => {
    const run = promisify(execFile);
    const tsx = path.join(ROOT, "node_modules", ".bin", "tsx");
    async function checkConfig(env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
      try {
        const { stdout, stderr } = await run(tsx, ["scripts/check-config.ts"], {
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

    /** The test environment's settings as on Vercel, with a database URL that nothing answers (port 1 on this machine). */
    const ON_VERCEL = {
      VERCEL: "1",
      APP_ENV: "staging",
      APP_URL: "https://date-feedback-test.vercel.app",
      FIELD_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 3).toString("base64")}`,
      ANTHROPIC_API_KEY: "sk-ant-sentinel-key",
      CRON_SECRET: "cron-sentinel-secret",
      STAGING_PASSCODE: "four",
      DATABASE_URL: "postgres://user_sentinel:pw-sentinel-123@127.0.0.1:1/app",
    };

    it("fails the build on a setting the app would refuse and on a database it can't connect to, naming variables, never values", async () => {
      const result = await checkConfig(ON_VERCEL);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Settings check failed.");
      expect(result.stderr).toContain("- STAGING_PASSCODE is required in staging, at least 8 characters long");
      expect(result.stderr).toContain("- DATABASE_URL: the app couldn't connect to the database: nothing answered at its host and port (ECONNREFUSED).");
      const printed = result.stdout + result.stderr;
      for (const secret of ["user_sentinel", "pw-sentinel-123", "127.0.0.1", "sk-ant-sentinel-key", "cron-sentinel-secret", "four"]) {
        expect(printed).not.toContain(secret);
      }
    }, 90_000);

    it("passes off Vercel with the settings the app accepts, without connecting anywhere", async () => {
      const result = await checkConfig({ ...ON_VERCEL, VERCEL: "", STAGING_PASSCODE: "long enough passcode" });
      expect(result).toMatchObject({ code: 0 });
      expect(result.stdout).toContain("Settings check passed.");
    }, 90_000);
  });
});
