import { sql } from "drizzle-orm";
import { FakeClock } from "@/server/clock";
import { loadConfig } from "@/server/config";
import { createAppContext, type AppContext } from "@/server/context";
import type { Db } from "@/server/db/client";
import { createMemoryEmailSender } from "@/server/email/dev";
import { createFakeLlm, type FakeLlm } from "@/server/llm/fake";
import { createMemoryLogger } from "@/server/logger";

export interface TestContext {
  ctx: AppContext;
  clock: FakeClock;
  llm: FakeLlm;
  email: ReturnType<typeof createMemoryEmailSender>;
  logger: ReturnType<typeof createMemoryLogger>;
  /** Empties every table and clears recorded emails, LLM calls, logs and rate-limit buckets. */
  reset(now?: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * A full AppContext over an in-memory PGlite database with migrations applied, a fake clock,
 * a fake LLM (no default handlers unless a test sets them), a memory email sender and a memory logger.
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
      ctx.rateLimiter.reset();
    },
    close: () => ctx.close(),
  };
}

export async function truncateAll(db: Db): Promise<void> {
  const result = await db.execute(
    sql`select tablename from pg_tables where schemaname = 'public' and tablename not like '\_\_%' and tablename <> 'taxonomy'`,
  );
  const tables = (result as unknown as { rows: { tablename: string }[] }).rows.map((r) => `"${r.tablename}"`);
  if (tables.length > 0) await db.execute(sql.raw(`truncate table ${tables.join(", ")} restart identity cascade`));
}
