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
import { consoleLogger, errorFields, type Logger } from "./logger";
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
  const handle = await startStep(logger, "database", () =>
    openDatabase({
      databaseUrl: config.databaseUrl,
      pgliteDataDir: config.pgliteDataDir,
      sslCa: config.databaseSslCa,
      logger,
    }),
  );
  await startStep(logger, "database", () => prepareDatabase(config, handle, logger));
  const clock = await startStep(logger, "test_clock", () => createClock(config, handle.db, overrides.clock ?? systemClock));
  const provider = overrides.llm ?? (await startStep(logger, "model_client", () => createLlm(config)));
  return {
    config,
    db: handle.db,
    dbKind: handle.kind,
    clock,
    crypto: createFieldCrypto(config.fieldKeys),
    llm: withHourlyCallCeiling(provider, { db: handle.db, clock, logger, maxCallsPerHour: config.llm.maxCallsPerHour }),
    email: overrides.email ?? (await startStep(logger, "email", () => createEmailSender(config, { db: handle.db, clock }))),
    logger,
    rateLimiter: createRateLimiter({ db: handle.db, clock }),
    close: () => handle.close(),
  };
}

/** The steps of starting the app, as app_start_failed names them. */
export type StartStep = "database" | "test_clock" | "model_client" | "email";

/**
 * Runs one step of starting the app, and when it fails logs app_start_failed with the step and the
 * error's class and code (a Postgres SQLSTATE such as 28P01, or a network code such as ENOTFOUND).
 * Without a context, route() has no logger, so this line is the only record of why every request
 * answers 500. Never the message: a driver's message can name the database user or host.
 */
async function startStep<T>(logger: Logger, step: StartStep, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    logger.error("app_start_failed", { step, ...errorFields(error), ...causeFields(error) });
    throw error;
  }
}

/** The ORM wraps a driver's error and keeps it as the cause, which holds the useful code. */
function causeFields(error: unknown): { cause_class?: string; cause_code?: string } {
  if (!(error instanceof Error) || error.cause === undefined) return {};
  const { error_name, code } = errorFields(error.cause);
  return { cause_class: typeof error_name === "string" ? error_name : undefined, cause_code: typeof code === "string" ? code : undefined };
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
