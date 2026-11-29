import { isStaging, loadConfig, type AppConfig } from "./config";
import { systemClock, type Clock } from "./clock";
import { createFieldCrypto, type FieldCrypto } from "./crypto/fields";
import { migrateDatabase, openDatabase, type Db, type DbHandle } from "./db/client";
import { claimDatabaseEnvironment } from "./db/environment-marker";
import { createConsoleEmailSender, createMemoryEmailSender } from "./email/dev";
import { createOutboxEmailSender } from "./email/outbox";
import type { EmailSender } from "./email/types";
import { withHourlyCallCeiling } from "./llm/ceiling";
import { createFakeLlm } from "./llm/fake";
import type { LlmClient } from "./llm/types";
import { consoleLogger, type Logger } from "./logger";
import { createRateLimiter, type RateLimiter } from "./ratelimit";
import { OffsetClock } from "./staging/clock";

/**
 * Everything a service needs, passed explicitly as the first argument (`ctx`).
 * Services never read process.env, call `new Date()`, or import a database singleton directly;
 * that keeps them testable with an in-memory database, a fake clock and fake providers.
 *
 * No app state lives in process memory: on a serverless host each request may land on another,
 * short-lived instance. The rate limiter and the model-call ceiling around `llm` keep their counts
 * in Postgres, and `crypto.keyedHash` gives the same result on every instance with the same key ring.
 * In the test environment (APP_ENV=staging) the clock is an OffsetClock whose offset lives in Postgres
 * too; getAppContext() brings it up to date before handing the context out.
 */
export interface AppContext {
  config: AppConfig;
  db: Db;
  dbKind: DbHandle["kind"];
  clock: Clock;
  crypto: FieldCrypto;
  llm: LlmClient;
  email: EmailSender;
  logger: Logger;
  rateLimiter: RateLimiter;
}

export interface ContextOverrides {
  /** In the test environment, the real time its offset clock runs ahead of. */
  clock?: Clock;
  /** Replaces the provider; the hourly call ceiling still wraps it. */
  llm?: LlmClient;
  email?: EmailSender;
  logger?: Logger;
}

async function createEmailSender(config: AppConfig, deps: { db: Db; clock: Clock }): Promise<EmailSender> {
  switch (config.email.provider) {
    case "memory":
      return createMemoryEmailSender();
    case "console":
      return createConsoleEmailSender();
    case "outbox":
      return createOutboxEmailSender({ config, ...deps });
    case "resend": {
      const { createResendEmailSender } = await import("./email/resend");
      return createResendEmailSender({ apiKey: config.email.resendApiKey!, from: config.email.from });
    }
  }
}

async function createLlm(config: AppConfig): Promise<LlmClient> {
  if (config.llm.provider === "anthropic") {
    const { createAnthropicLlm } = await import("./llm/anthropic");
    return createAnthropicLlm();
  }
  // Importing the fake defaults registers scripted handlers so local development works without a key.
  await import("./llm/fake-defaults");
  return createFakeLlm();
}

/**
 * Builds a context from config. Opens the database and prepares it (prepareDatabase). In the test
 * environment the clock is always the offset clock, over `overrides.clock` as real time when given,
 * and its offset is read here.
 */
export async function createAppContext(config: AppConfig, overrides: ContextOverrides = {}): Promise<AppContext & { close(): Promise<void> }> {
  const logger = overrides.logger ?? consoleLogger;
  const handle = await openDatabase({
    databaseUrl: config.databaseUrl,
    pgliteDataDir: config.pgliteDataDir,
    sslCa: config.databaseSslCa,
    logger,
  });
  await prepareDatabase(config, handle, logger);
  const clock = await createClock(config, handle.db, overrides.clock ?? systemClock);
  const provider = overrides.llm ?? (await createLlm(config));
  return {
    config,
    db: handle.db,
    dbKind: handle.kind,
    clock,
    crypto: createFieldCrypto(config.fieldKeys),
    llm: withHourlyCallCeiling(provider, { db: handle.db, clock, logger, maxCallsPerHour: config.llm.maxCallsPerHour }),
    email: overrides.email ?? (await createEmailSender(config, { db: handle.db, clock })),
    logger,
    rateLimiter: createRateLimiter({ db: handle.db, clock }),
    close: () => handle.close(),
  };
}

/**
 * Embedded PGlite gets its migrations here. Postgres was migrated by scripts/migrate.ts; before anything
 * else touches it, it must be this environment's own (production and the test environment claim an
 * unclaimed one), so the test environment can't run on production's database (db/environment-marker.ts).
 * A failure closes the handle: the next request opens the database afresh and checks again.
 */
async function prepareDatabase(config: AppConfig, handle: DbHandle, logger: Logger): Promise<void> {
  try {
    if (handle.kind === "pglite") await migrateDatabase(handle);
    else await claimDatabaseEnvironment({ db: handle.db, logger }, config.env);
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

async function createClock(config: AppConfig, db: Db, base: Clock): Promise<Clock> {
  if (!isStaging(config)) return base;
  const clock = new OffsetClock(db, base);
  await clock.refresh();
  return clock;
}

// The process-wide context lives on globalThis so Next.js dev reloads reuse one database handle
// (two PGlite instances on the same data directory would corrupt it).
const GLOBAL_KEY = Symbol.for("dating-feedback.app-context");
type GlobalWithContext = typeof globalThis & { [GLOBAL_KEY]?: Promise<AppContext> };

/**
 * The process-wide context, for route handlers (through route()) and pages. Its clock is brought up
 * to date first: in the test environment another instance may have moved the offset (a cached read,
 * at most one query a second); everywhere else that does nothing.
 */
export async function getAppContext(): Promise<AppContext> {
  const g = globalThis as GlobalWithContext;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = createAppContext(loadConfig()).catch((error) => {
      g[GLOBAL_KEY] = undefined;
      throw error;
    });
  }
  const ctx = await g[GLOBAL_KEY]!;
  await ctx.clock.refresh?.();
  return ctx;
}

/** Tests (or scripts) can install their own context for code paths that call getAppContext(). */
export function setAppContext(ctx: AppContext | undefined): void {
  const g = globalThis as GlobalWithContext;
  g[GLOBAL_KEY] = ctx ? Promise.resolve(ctx) : undefined;
}
