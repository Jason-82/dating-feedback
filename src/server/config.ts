import { createHash } from "node:crypto";
import { z } from "zod";
import { LINKS_PER_30_DAYS, TEST_ENVIRONMENT_LINKS_PER_30_DAYS } from "@/lib/domain";
import { parseFieldKeyRing, type FieldKey } from "./crypto/fields";

/**
 * Runtime configuration, read once from environment variables. See .env.example for every variable.
 * In development everything has a working default (embedded PGlite database, a scripted fake LLM,
 * emails printed to the console), so `npm run dev` works with no setup. The names the
 * Supabase–Vercel integration sets (POSTGRES_URL, POSTGRES_URL_NON_POOLING) are read when the app's
 * own (DATABASE_URL, DATABASE_MIGRATION_URL) aren't set.
 *
 * Two environments are deployed for people to use (isDeployed): production, and the test environment
 * (APP_ENV=staging) where the founder plays every part before anyone is invited. Both refuse to start
 * without real secrets, and every security setting treats them alike. The test environment differs
 * only in what config.staging turns on, which production refuses: emails kept in an outbox, a passcode
 * that signs in without email, a clock that can be moved forward, and a higher link cap.
 */
export type AppEnv = "development" | "test" | "staging" | "production";
export type LlmProvider = "anthropic" | "fake";
/** outbox: the test environment's stand-in for sending (email/outbox.ts); no other environment may use it. */
export type EmailProvider = "console" | "resend" | "memory" | "outbox";
export type Effort = "low" | "medium" | "high";

export interface AppConfig {
  env: AppEnv;
  /** Public origin, no trailing slash, e.g. https://example.com. Used for links and Origin checks. */
  appUrl: string;
  appName: string;
  /**
   * Postgres connection string the app runs on (on Supabase, the transaction pooler, port 6543), or
   * null to use the embedded PGlite database.
   */
  databaseUrl: string | null;
  /** Connection string migrations run on (on Supabase, the session pooler); the runtime URL if none is set. */
  databaseMigrationUrl: string | null;
  /** PEM certificate(s) the database server's TLS certificate is verified against; null encrypts without verifying. */
  databaseSslCa: string | null;
  /** Data directory for embedded PGlite (ignored when databaseUrl is set). "memory://" keeps it in memory. */
  pgliteDataDir: string;
  fieldKeys: FieldKey[];
  /** Bearer secret for /api/cron/tick, required where the app is deployed. Null (development) disables the endpoint. */
  cronSecret: string | null;
  llm: {
    provider: LlmProvider;
    interviewModel: string;
    extractionModel: string;
    interviewEffort: Effort;
    extractionEffort: Effort;
    /** Per-attempt timeout for interview turns, ms (at most MAX_INTERVIEW_TIMEOUT_MS). */
    interviewTimeoutMs: number;
    /** Model calls allowed app-wide per clock hour (llm/ceiling.ts); over it, calls fail as over_budget. */
    maxCallsPerHour: number;
  };
  /** The self-answering check (responder/grouping.ts). */
  grouping: {
    /**
     * Whether answers from one network (the IP address; for IPv6 its /64) count as one responder, as
     * well as answers from one browser. Always on in production; off by default in the test
     * environment, where one person answers as many pretend people from one network.
     */
    useNetworkSignal: boolean;
  };
  email: {
    provider: EmailProvider;
    from: string;
    resendApiKey: string | null;
  };
  oauth: {
    google: { clientId: string; clientSecret: string } | null;
    apple: { clientId: string; teamId: string; keyId: string; privateKeyPem: string } | null;
  };
  /**
   * Run the job scheduler and queue inside the web server process (dev default; required with PGlite).
   * Never on Vercel, whose instances are short-lived: there the cron endpoint runs jobs.
   */
  runJobsInProcess: boolean;
  /** Header the host sets with the client IP (see clientIp in http.ts); null uses the right-most X-Forwarded-For hop. */
  clientIpHeader: string | null;
  /** Feedback links a requester may make per rolling 30 days (LINKS_PER_30_DAYS; higher in the test environment). */
  linksPer30Days: number;
  /** The test environment's own settings (APP_ENV=staging), null everywhere else. */
  staging: StagingConfig | null;
}

export interface StagingConfig {
  /** STAGING_PASSCODE: signs in without email, and confirms a reset of the test data (staging/passcode.ts). */
  passcode: string;
  /** STAFF_EMAILS, lower-cased: made active admins on each deploy when missing (scripts/migrate.ts). */
  staffEmails: string[];
}

const optional = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === "" ? undefined : v.trim()));

const EnvSchema = z.object({
  NODE_ENV: optional,
  APP_ENV: optional,
  APP_URL: optional,
  APP_NAME: optional,
  DATABASE_URL: optional,
  /** Set by the Supabase–Vercel integration: the transaction pooler. Used when DATABASE_URL isn't set. */
  POSTGRES_URL: optional,
  DATABASE_MIGRATION_URL: optional,
  /** Set by the Supabase–Vercel integration: a connection that isn't through the transaction pooler. */
  POSTGRES_URL_NON_POOLING: optional,
  DATABASE_SSL_CA: optional,
  PGLITE_DATA_DIR: optional,
  FIELD_ENCRYPTION_KEYS: optional,
  CRON_SECRET: optional,
  LLM_PROVIDER: optional,
  ANTHROPIC_API_KEY: optional,
  LLM_INTERVIEW_MODEL: optional,
  LLM_EXTRACTION_MODEL: optional,
  LLM_INTERVIEW_EFFORT: optional,
  LLM_EXTRACTION_EFFORT: optional,
  LLM_INTERVIEW_TIMEOUT_MS: optional,
  LLM_MAX_CALLS_PER_HOUR: optional,
  GROUPING_USE_NETWORK: optional,
  EMAIL_PROVIDER: optional,
  EMAIL_FROM: optional,
  RESEND_API_KEY: optional,
  GOOGLE_CLIENT_ID: optional,
  GOOGLE_CLIENT_SECRET: optional,
  APPLE_CLIENT_ID: optional,
  APPLE_TEAM_ID: optional,
  APPLE_KEY_ID: optional,
  APPLE_PRIVATE_KEY: optional,
  RUN_JOBS_IN_PROCESS: optional,
  CLIENT_IP_HEADER: optional,
  STAGING_PASSCODE: optional,
  STAFF_EMAILS: optional,
  /** Set by Vercel on its build machines and functions. */
  VERCEL: optional,
});
type Env = z.infer<typeof EnvSchema>;

export const DEFAULT_MODEL = "claude-opus-5-5";
/** Default ceiling on model calls app-wide per clock hour (LLM_MAX_CALLS_PER_HOUR). */
export const DEFAULT_MAX_LLM_CALLS_PER_HOUR = 2000;
/**
 * Upper bound for LLM_INTERVIEW_TIMEOUT_MS: a turn makes at most two model attempts, and both must
 * fit, with time left for the database, in the interview route's 60-second limit (its maxDuration).
 */
export const MAX_INTERVIEW_TIMEOUT_MS = 25_000;
/** STAGING_PASSCODE is at least this many characters. */
export const MIN_STAGING_PASSCODE_LENGTH = 8;

const APP_ENVS = ["development", "test", "staging", "production"] as const satisfies readonly AppEnv[];

/**
 * Production and the test environment: deployed for people to use, so both get production's security
 * (real secrets, https, secure cookies, no development stand-ins). Branch on this, not on
 * `env === "production"`, for anything about security.
 */
export function isDeployed(config: Pick<AppConfig, "env">): boolean {
  return config.env === "production" || config.env === "staging";
}

/** The test environment (APP_ENV=staging), where config.staging is set. */
export function isStaging(config: Pick<AppConfig, "env">): boolean {
  return config.env === "staging";
}

/**
 * Whether these variables describe the test environment, read without validating anything else, so
 * it never throws: the banner that marks every page there must show even when the rest of the
 * configuration is broken and the app can't start.
 */
export function isStagingEnv(source: Record<string, string | undefined> = process.env): boolean {
  try {
    return appEnvOf(EnvSchema.parse(source)) === "staging";
  } catch {
    return false;
  }
}

/**
 * For scripts/migrate.ts: the test environment's STAFF_EMAILS, read without the app's other secrets
 * (a build machine has them, but the script needs nothing else). Null outside the test environment.
 */
export function loadStagingStaffEmails(source: Record<string, string | undefined> = process.env): string[] | null {
  const e = EnvSchema.parse(source);
  return appEnvOf(e) === "staging" ? staffEmailsFrom(e.STAFF_EMAILS) : null;
}

/** A fixed, publicly known key for local development and tests only. Never valid where the app is deployed. */
function devFieldKeys(): FieldKey[] {
  return [{ kid: "dev", key: createHash("sha256").update("dating-feedback local development key").digest() }];
}

function pickEnum<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T, name: string): T {
  if (value === undefined) return fallback;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`${name} must be one of ${allowed.join(", ")}`);
}

function pickBoolean(value: string | undefined, fallback: boolean, name: string): boolean {
  if (value === undefined) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${name} must be true or false`);
}

function appEnvOf(e: Env): AppEnv {
  return pickEnum(e.APP_ENV ?? e.NODE_ENV, APP_ENVS, "development", "APP_ENV");
}

const StaffEmail = z.email().max(254);

/** Comma-separated, lower-cased, without repeats. The error never repeats an address. */
function staffEmailsFrom(value: string | undefined): string[] {
  const emails = [...new Set((value ?? "").split(",").map((part) => part.trim().toLowerCase()).filter(Boolean))];
  if (emails.some((email) => !StaffEmail.safeParse(email).success)) {
    throw new Error("STAFF_EMAILS must be a comma-separated list of email addresses");
  }
  return emails;
}

function stagingConfigFrom(e: Env): StagingConfig {
  const passcode = e.STAGING_PASSCODE;
  if (passcode === undefined || [...passcode].length < MIN_STAGING_PASSCODE_LENGTH) {
    throw new Error(`STAGING_PASSCODE is required in staging, at least ${MIN_STAGING_PASSCODE_LENGTH} characters long`);
  }
  return { passcode, staffEmails: staffEmailsFrom(e.STAFF_EMAILS) };
}

/**
 * The first of these variables that is set, checked to be a postgres:// URL, or null. The error
 * names the variable, never its value (it holds a password). Only the scheme is checked here:
 * node-postgres accepts forms a WHATWG URL doesn't (a Unix socket with a user), and db/client.ts
 * parses the rest.
 */
function databaseUrlFrom(e: Env, names: readonly ("DATABASE_URL" | "POSTGRES_URL" | "DATABASE_MIGRATION_URL" | "POSTGRES_URL_NON_POOLING")[]): string | null {
  const name = names.find((candidate) => e[candidate] !== undefined);
  if (name === undefined) return null;
  const value = e[name]!;
  if (!/^postgres(?:ql)?:\/\//i.test(value)) throw new Error(`${name} must be a postgres:// URL`);
  return value;
}

/** The PEM, which may be given on one line with literal \n sequences. */
function sslCaPem(value: string): string {
  const pem = value.replace(/\\n/g, "\n");
  if (!pem.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_SSL_CA must be a PEM certificate");
  return pem;
}

export type DatabaseConfig = Pick<AppConfig, "env" | "databaseUrl" | "databaseMigrationUrl" | "databaseSslCa" | "pgliteDataDir">;

/**
 * Only the database settings, for the scripts that need nothing else (migrate.ts, staff-add.ts): a
 * build machine has the database's variables but needn't have the app's secrets. Validates what it
 * reads; requires nothing.
 */
export function loadDatabaseConfig(source: Record<string, string | undefined> = process.env): DatabaseConfig {
  const e = EnvSchema.parse(source);
  const env = appEnvOf(e);
  const databaseUrl = databaseUrlFrom(e, ["DATABASE_URL", "POSTGRES_URL"]);
  return {
    env,
    databaseUrl,
    databaseMigrationUrl: databaseUrlFrom(e, ["DATABASE_MIGRATION_URL", "POSTGRES_URL_NON_POOLING"]) ?? databaseUrl,
    databaseSslCa: e.DATABASE_SSL_CA ? sslCaPem(e.DATABASE_SSL_CA) : null,
    pgliteDataDir: e.PGLITE_DATA_DIR ?? (env === "test" ? "memory://" : ".data/pglite"),
  };
}

export function loadConfig(source: Record<string, string | undefined> = process.env): AppConfig {
  const e = EnvSchema.parse(source);
  const database = loadDatabaseConfig(source);
  const env = database.env;
  const deployed = isDeployed({ env });
  const staging = env === "staging";

  const appUrl = (e.APP_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  if (deployed && !appUrl.startsWith("https://")) throw new Error(`APP_URL must be https in ${env}`);

  let fieldKeys: FieldKey[];
  if (e.FIELD_ENCRYPTION_KEYS) fieldKeys = parseFieldKeyRing(e.FIELD_ENCRYPTION_KEYS);
  else if (deployed) throw new Error(`FIELD_ENCRYPTION_KEYS is required in ${env} (npm run keys:generate)`);
  else fieldKeys = devFieldKeys();

  if (deployed && !database.databaseUrl) throw new Error(`DATABASE_URL (or POSTGRES_URL) is required in ${env}`);
  // On Vercel an embedded database would belong to one short-lived instance: each request could see
  // a different, empty one. Whatever APP_ENV says, a deployment there must have a real database.
  if (e.VERCEL && !database.databaseUrl) throw new Error("DATABASE_URL (or POSTGRES_URL) is required on Vercel");
  // Background jobs (extraction, transcript deletion, reports) run only when something drives them,
  // and on Vercel that is Vercel Cron calling the tick with this secret.
  if (deployed && !e.CRON_SECRET) throw new Error(`CRON_SECRET is required in ${env}`);

  const llmProvider = pickEnum<LlmProvider>(
    e.LLM_PROVIDER,
    ["anthropic", "fake"],
    e.ANTHROPIC_API_KEY ? "anthropic" : "fake",
    "LLM_PROVIDER",
  );
  if (deployed && llmProvider !== "anthropic") throw new Error(`LLM_PROVIDER must be anthropic in ${env}`);
  if (deployed && !e.ANTHROPIC_API_KEY) throw new Error(`ANTHROPIC_API_KEY is required in ${env}`);

  const emailProvider = pickEnum<EmailProvider>(
    e.EMAIL_PROVIDER,
    ["console", "resend", "memory", "outbox"],
    env === "test" ? "memory" : staging ? "outbox" : "console",
    "EMAIL_PROVIDER",
  );
  if (emailProvider === "resend" && !e.RESEND_API_KEY) throw new Error("RESEND_API_KEY is required for EMAIL_PROVIDER=resend");
  if (env === "production" && emailProvider !== "resend") throw new Error("EMAIL_PROVIDER must be resend in production");
  // The test environment never sends email: its pretend people's addresses may belong to real ones,
  // and a console sender would put sign-in links in the host's logs.
  if (staging && emailProvider !== "outbox") throw new Error("EMAIL_PROVIDER must be outbox in staging");
  if (!staging && emailProvider === "outbox") throw new Error("EMAIL_PROVIDER=outbox is only for the test environment (APP_ENV=staging)");
  if (env === "production" && e.STAGING_PASSCODE) throw new Error("STAGING_PASSCODE must not be set in production");

  const google =
    e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET
      ? { clientId: e.GOOGLE_CLIENT_ID, clientSecret: e.GOOGLE_CLIENT_SECRET }
      : null;
  const apple =
    e.APPLE_CLIENT_ID && e.APPLE_TEAM_ID && e.APPLE_KEY_ID && e.APPLE_PRIVATE_KEY
      ? {
          clientId: e.APPLE_CLIENT_ID,
          teamId: e.APPLE_TEAM_ID,
          keyId: e.APPLE_KEY_ID,
          // Allow the PEM to be passed on one line with literal \n sequences.
          privateKeyPem: e.APPLE_PRIVATE_KEY.replace(/\\n/g, "\n"),
        }
      : null;

  const efforts = ["low", "medium", "high"] as const;
  const timeout = Number(e.LLM_INTERVIEW_TIMEOUT_MS ?? "15000");
  if (!Number.isFinite(timeout) || timeout < 1000 || timeout > MAX_INTERVIEW_TIMEOUT_MS) {
    throw new Error(`LLM_INTERVIEW_TIMEOUT_MS must be a number of ms from 1000 to ${MAX_INTERVIEW_TIMEOUT_MS}`);
  }
  const maxCallsPerHour = Number(e.LLM_MAX_CALLS_PER_HOUR ?? DEFAULT_MAX_LLM_CALLS_PER_HOUR);
  if (!Number.isInteger(maxCallsPerHour) || maxCallsPerHour < 1) throw new Error("LLM_MAX_CALLS_PER_HOUR must be a whole number >= 1");

  // Off by default in the test environment, where one person answers as many pretend people from one
  // network, each in its own private window: the browser signal still counts one window as one person.
  const useNetworkSignal = pickBoolean(e.GROUPING_USE_NETWORK, !staging, "GROUPING_USE_NETWORK");
  // Without the network signal, one person answering from several browsers counts as several
  // responders, which production must never allow (spec: Privacy, self-answering).
  if (env === "production" && !useNetworkSignal) throw new Error("GROUPING_USE_NETWORK can't be turned off in production");

  return {
    ...database,
    appUrl,
    appName: e.APP_NAME ?? "Date Feedback",
    fieldKeys,
    cronSecret: e.CRON_SECRET ?? null,
    llm: {
      provider: llmProvider,
      interviewModel: e.LLM_INTERVIEW_MODEL ?? DEFAULT_MODEL,
      extractionModel: e.LLM_EXTRACTION_MODEL ?? DEFAULT_MODEL,
      interviewEffort: pickEnum(e.LLM_INTERVIEW_EFFORT, efforts, "low", "LLM_INTERVIEW_EFFORT"),
      extractionEffort: pickEnum(e.LLM_EXTRACTION_EFFORT, efforts, "medium", "LLM_EXTRACTION_EFFORT"),
      interviewTimeoutMs: timeout,
      maxCallsPerHour,
    },
    grouping: { useNetworkSignal },
    email: {
      provider: emailProvider,
      from: e.EMAIL_FROM ?? "Date Feedback <no-reply@localhost>",
      resendApiKey: e.RESEND_API_KEY ?? null,
    },
    oauth: { google, apple },
    runJobsInProcess: !e.VERCEL && (e.RUN_JOBS_IN_PROCESS ? e.RUN_JOBS_IN_PROCESS === "true" : !database.databaseUrl && env !== "test"),
    clientIpHeader: e.CLIENT_IP_HEADER?.toLowerCase() ?? null,
    linksPer30Days: staging ? TEST_ENVIRONMENT_LINKS_PER_30_DAYS : LINKS_PER_30_DAYS,
    staging: staging ? stagingConfigFrom(e) : null,
  };
}
