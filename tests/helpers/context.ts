import { sql } from "drizzle-orm";
import { FakeClock } from "@/server/clock";
import { loadConfig } from "@/server/config";
import { createAppContext, type AppContext } from "@/server/context";
import type { Db } from "@/server/db/client";
import { createMemoryEmailSender } from "@/server/email/dev";
import { createFakeLlm, type FakeLlm } from "@/server/llm/fake";
import { createMemoryLogger } from "@/server/logger";
import { offsetClockOf } from "@/server/staging";
import type { TestRecorder } from "@/server/test-recorder";

export interface TestContext {
  ctx: AppContext;
  clock: FakeClock;
  llm: FakeLlm;
  email: ReturnType<typeof createMemoryEmailSender>;
  logger: ReturnType<typeof createMemoryLogger>;
  /**
   * Empties every table but the taxonomy (rate-limit buckets, self-answering signals and model-call
   * counts included) and clears recorded emails, LLM calls and logs.
   */
  reset(now?: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * A full AppContext over an in-memory PGlite database with migrations applied, a fake clock,
 * a fake LLM (no default handlers unless a test sets them; ctx.llm is it behind the hourly call
 * ceiling), a memory email sender and a memory logger.
 *
 * Typical use, one database per test file:
 *
 *   let t: TestContext;
 *   beforeAll(async () => { t = await createTestContext(); });
 *   beforeEach(async () => { await t.reset(); });
 *   afterAll(async () => { await t.close(); });
 */
export async function createTestContext(options: { now?: string; env?: Record<string, string> } = {}): Promise<TestContext> {
  const config = loadConfig({
    APP_ENV: "test",
    APP_URL: "http://localhost:3000",
    PGLITE_DATA_DIR: "memory://",
    CRON_SECRET: "test-cron-secret",
    ...options.env,
  });
  const clock = new FakeClock(options.now ?? "2026-11-02T15:00:00.000Z");
  const llm = createFakeLlm();
  const email = createMemoryEmailSender();
  const logger = createMemoryLogger();
  const ctx = await createAppContext(config, { clock, llm, email, logger });

  return {
    ctx,
    clock,
    llm,
    email,
    logger,
    async reset(now) {
      await truncateAll(ctx.db);
      clock.set(now ?? options.now ?? "2026-11-02T15:00:00.000Z");
      email.clear();
      llm.calls.length = 0;
      logger.entries.length = 0;
    },
    close: () => ctx.close(),
  };
}

/** The test environment's (APP_ENV=staging) public origin, as on Vercel. */
export const STAGING_URL = "https://date-feedback-test.vercel.app";
export const STAGING_PASSCODE = "correct horse battery";

/**
 * Everything the test environment requires. The database URL is only there to satisfy config:
 * createStagingTestContext opens an in-memory PGlite instead, and the fake LLM stands in for Anthropic.
 */
export const STAGING_ENV: Record<string, string> = {
  APP_ENV: "staging",
  APP_URL: STAGING_URL,
  DATABASE_URL: "postgres://app:pw@db.example.com:5432/app",
  PGLITE_DATA_DIR: "memory://",
  FIELD_ENCRYPTION_KEYS: `staging:${Buffer.alloc(32, 7).toString("base64")}`,
  ANTHROPIC_API_KEY: "sk-test-never-called",
  CRON_SECRET: "test-cron-secret",
  STAGING_PASSCODE,
  STAFF_EMAILS: "founder@example.com",
};

export interface StagingTestContext {
  ctx: AppContext;
  /** Real time: what the test environment's offset clock (ctx.clock) runs ahead of. */
  clock: FakeClock;
  llm: FakeLlm;
  logger: ReturnType<typeof createMemoryLogger>;
  /** Empties every table but the taxonomy, puts the offset clock back on real time, clears calls and logs. */
  reset(now?: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * createTestContext for the test environment (APP_ENV=staging): its real config, the offset clock
 * over a fake real-time clock, and the outbox as the email sender (no memory sender), over an
 * in-memory PGlite standing in for its Postgres. The fake LLM stands in for Anthropic, with the
 * AI testing tools' call log around it, and their recorder is on: pass `testRecorder` to swap in
 * another (one that fails, say), or null for none.
 */
export async function createStagingTestContext(
  options: { now?: string; env?: Record<string, string>; testRecorder?: TestRecorder | null } = {},
): Promise<StagingTestContext> {
  const config = { ...loadConfig({ ...STAGING_ENV, ...options.env }), databaseUrl: null, pgliteDataDir: "memory://" };
  const start = options.now ?? "2026-11-02T15:00:00.000Z";
  const clock = new FakeClock(start);
  const llm = createFakeLlm();
  const logger = createMemoryLogger();
  const ctx = await createAppContext(config, { clock, llm, logger, ...(options.testRecorder === undefined ? {} : { testRecorder: options.testRecorder }) });
  return {
    ctx,
    clock,
    llm,
    logger,
    async reset(now) {
      await truncateAll(ctx.db);
      clock.set(now ?? start);
      offsetClockOf(ctx).adopt(0);
      llm.calls.length = 0;
      logger.entries.length = 0;
    },
    close: () => ctx.close(),
  };
}

export async function truncateAll(db: Db): Promise<void> {
  const result = await db.execute(
    sql`select tablename from pg_tables where schemaname = 'public' and left(tablename, 2) <> '__' and tablename <> 'taxonomy'`,
  );
  const tables = (result as unknown as { rows: { tablename: string }[] }).rows.map((r) => `"${r.tablename}"`);
  if (tables.length > 0) await db.execute(sql.raw(`truncate table ${tables.join(", ")} restart identity cascade`));
}
