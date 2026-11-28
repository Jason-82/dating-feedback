import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { maxDuration as cronTickMaxDuration } from "@/app/api/cron/tick/route";
import { maxDuration as interviewEndMaxDuration } from "@/app/api/r/[token]/interview/end/route";
import { maxDuration as interviewMessageMaxDuration } from "@/app/api/r/[token]/interview/message/route";
import { maxDuration as interviewStartMaxDuration } from "@/app/api/r/[token]/interview/route";
import { maxDuration as testClockMaxDuration } from "@/app/api/staff/test/clock/route";
import { maxDuration as testJobsMaxDuration } from "@/app/api/staff/test/jobs/route";
import { MAX_INTERVIEW_TIMEOUT_MS } from "@/server/config";
import { CRON_TICK_LIMITS } from "@/server/jobs/runner";
import { RUN_NOW_LIMITS } from "@/server/staging";

/** How the app is deployed on Vercel (vercel.json, package.json, the routes' time limits, scripts/migrate.ts). */

const ROOT = process.cwd();
const readJsonFile = (name: string) => JSON.parse(readFileSync(path.join(ROOT, name), "utf8")) as Record<string, unknown>;

describe("deploying to Vercel", () => {
  it("builds by migrating first, in Cleveland, next to the database in Ohio, and calls the job tick every minute", () => {
    expect(readJsonFile("vercel.json")).toMatchObject({
      buildCommand: "npm run vercel-build",
      regions: ["cle1"],
      crons: [{ path: "/api/cron/tick", schedule: "* * * * *" }],
    });
    // `&&`: a failed migration fails the build, so the previous deployment stays live.
    expect((readJsonFile("package.json").scripts as Record<string, string>)["vercel-build"]).toBe("tsx scripts/migrate.ts && next build");
  });

  it("gives the job tick and the interview routes 60 seconds, and keeps the tick's own budget and a turn's model time under that", () => {
    for (const seconds of [cronTickMaxDuration, interviewStartMaxDuration, interviewMessageMaxDuration, interviewEndMaxDuration]) {
      expect(seconds).toBe(60);
    }
    expect(CRON_TICK_LIMITS.maxMs).toBeLessThan(CRON_TICK_LIMITS.deadlineMs);
    expect(CRON_TICK_LIMITS.deadlineMs).toBeLessThan(cronTickMaxDuration * 1000);
    // Two attempts per turn, each cut off at its timeout.
    expect(2 * MAX_INTERVIEW_TIMEOUT_MS).toBeLessThan(interviewMessageMaxDuration * 1000);
  });

  it("gives the test panel's jump and run-now routes 60 seconds too, with their run of due work inside that", () => {
    expect(testClockMaxDuration).toBe(60);
    expect(testJobsMaxDuration).toBe(60);
    expect(RUN_NOW_LIMITS.maxMs).toBeLessThan(RUN_NOW_LIMITS.deadlineMs);
    expect(RUN_NOW_LIMITS.deadlineMs).toBeLessThan(testJobsMaxDuration * 1000);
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
});
