import { createHash } from "node:crypto";
import { z } from "zod";
import { parseFieldKeyRing, type FieldKey } from "./crypto/fields";

/**
 * Runtime configuration, read once from environment variables. See .env.example for every variable.
 * In development everything has a working default (embedded PGlite database, a scripted fake LLM,
 * emails printed to the console), so `npm run dev` works with no setup. Production refuses to start
 * without real secrets. The names the Supabase–Vercel integration sets (POSTGRES_URL,
 * POSTGRES_URL_NON_POOLING) are read when the app's own (DATABASE_URL, DATABASE_MIGRATION_URL) aren't set.
 */
export type AppEnv = "development" | "test" | "production";
export type LlmProvider = "anthropic" | "fake";
export type EmailProvider = "console" | "resend" | "memory";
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
  /** Bearer secret for POST /api/cron/tick. Null disables the endpoint. */
  cronSecret: string | null;
  llm: {
    provider: LlmProvider;
    interviewModel: string;
    extractionModel: string;
    interviewEffort: Effort;
    extractionEffort: Effort;
    /** Per-call timeout for interview turns, ms. */
    interviewTimeoutMs: number;
    /** Model calls allowed app-wide per clock hour (llm/ceiling.ts); over it, calls fail as over_budget. */
    maxCallsPerHour: number;
  };
  /** The self-answering check (responder/grouping.ts). */
  grouping: {
    /**
     * Whether answers from one network (the IP address; for IPv6 its /64) count as one responder, as
     * well as answers from one browser. Always on in production; a test environment where one person
     * answers as many pretend people from one network turns it off.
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
  /** Set by Vercel on its build machines and functions. */
  VERCEL: optional,
});
type Env = z.infer<typeof EnvSchema>;

export const DEFAULT_MODEL = "claude-opus-5-5";
/** Default ceiling on model calls app-wide per clock hour (LLM_MAX_CALLS_PER_HOUR). */
export const DEFAULT_MAX_LLM_CALLS_PER_HOUR = 2000;

/** A fixed, publicly known key for local development only. Never valid in production. */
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
  return pickEnum(e.APP_ENV ?? e.NODE_ENV, ["development", "test", "production"], "development", "APP_ENV");
}

/**
 * The first of these variables that is set, checked to be a postgres:// URL, or null. The error
 * names the variable, never its value (it holds a password).
 */
function databaseUrlFrom(e: Env, names: readonly ("DATABASE_URL" | "POSTGRES_URL" | "DATABASE_MIGRATION_URL" | "POSTGRES_URL_NON_POOLING")[]): string | null {
  const name = names.find((candidate) => e[candidate] !== undefined);
  if (name === undefined) return null;
  const value = e[name]!;
  let protocol: string | null = null;
  try {
    protocol = new URL(value).protocol;
  } catch {
    // Reported below without the value.
  }
  if (protocol !== "postgres:" && protocol !== "postgresql:") throw new Error(`${name} must be a postgres:// URL`);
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
 * Only the database settings, for scripts/migrate.ts: a build machine has the database's variables
 * but needn't have the app's secrets. Validates what it reads; requires nothing.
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
  const isProd = env === "production";

  const appUrl = (e.APP_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  if (isProd && !appUrl.startsWith("https://")) throw new Error("APP_URL must be https in production");

  let fieldKeys: FieldKey[];
  if (e.FIELD_ENCRYPTION_KEYS) fieldKeys = parseFieldKeyRing(e.FIELD_ENCRYPTION_KEYS);
  else if (isProd) throw new Error("FIELD_ENCRYPTION_KEYS is required in production (npm run keys:generate)");
  else fieldKeys = devFieldKeys();

  if (isProd && !database.databaseUrl) throw new Error("DATABASE_URL (or POSTGRES_URL) is required in production");

  const llmProvider = pickEnum<LlmProvider>(
    e.LLM_PROVIDER,
    ["anthropic", "fake"],
    e.ANTHROPIC_API_KEY ? "anthropic" : "fake",
    "LLM_PROVIDER",
  );
  if (isProd && llmProvider !== "anthropic") throw new Error("LLM_PROVIDER must be anthropic in production");

  const emailProvider = pickEnum<EmailProvider>(
    e.EMAIL_PROVIDER,
    ["console", "resend", "memory"],
    env === "test" ? "memory" : "console",
    "EMAIL_PROVIDER",
  );
  if (emailProvider === "resend" && !e.RESEND_API_KEY) throw new Error("RESEND_API_KEY is required for EMAIL_PROVIDER=resend");
  if (isProd && emailProvider !== "resend") throw new Error("EMAIL_PROVIDER must be resend in production");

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
  if (!Number.isFinite(timeout) || timeout < 1000) throw new Error("LLM_INTERVIEW_TIMEOUT_MS must be a number of ms >= 1000");
  const maxCallsPerHour = Number(e.LLM_MAX_CALLS_PER_HOUR ?? DEFAULT_MAX_LLM_CALLS_PER_HOUR);
  if (!Number.isInteger(maxCallsPerHour) || maxCallsPerHour < 1) throw new Error("LLM_MAX_CALLS_PER_HOUR must be a whole number >= 1");

  const useNetworkSignal = pickBoolean(e.GROUPING_USE_NETWORK, true, "GROUPING_USE_NETWORK");
  // Without the network signal, one person answering from several browsers counts as several
  // responders, which production must never allow (spec: Privacy, self-answering).
  if (isProd && !useNetworkSignal) throw new Error("GROUPING_USE_NETWORK can't be turned off in production");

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
  };
}
