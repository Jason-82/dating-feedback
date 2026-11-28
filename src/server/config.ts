import { createHash } from "node:crypto";
import { z } from "zod";
import { parseFieldKeyRing, type FieldKey } from "./crypto/fields";

/**
 * Runtime configuration, read once from environment variables. See .env.example for every variable.
 * In development everything has a working default (embedded PGlite database, a scripted fake LLM,
 * emails printed to the console), so `npm run dev` works with no setup. Production refuses to start
 * without real secrets.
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
  /** Postgres connection string, or null to use the embedded PGlite database. */
  databaseUrl: string | null;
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
  /** Run the job scheduler and queue inside the web server process (dev default; required with PGlite). */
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
});

export const DEFAULT_MODEL = "claude-opus-5-5";

/** A fixed, publicly known key for local development only. Never valid in production. */
function devFieldKeys(): FieldKey[] {
  return [{ kid: "dev", key: createHash("sha256").update("dating-feedback local development key").digest() }];
}

function pickEnum<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T, name: string): T {
  if (value === undefined) return fallback;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`${name} must be one of ${allowed.join(", ")}`);
}

export function loadConfig(source: Record<string, string | undefined> = process.env): AppConfig {
  const e = EnvSchema.parse(source);
  const env: AppEnv = pickEnum(e.APP_ENV ?? e.NODE_ENV, ["development", "test", "production"], "development", "APP_ENV");
  const isProd = env === "production";

  const appUrl = (e.APP_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  if (isProd && !appUrl.startsWith("https://")) throw new Error("APP_URL must be https in production");

  let fieldKeys: FieldKey[];
  if (e.FIELD_ENCRYPTION_KEYS) fieldKeys = parseFieldKeyRing(e.FIELD_ENCRYPTION_KEYS);
  else if (isProd) throw new Error("FIELD_ENCRYPTION_KEYS is required in production (npm run keys:generate)");
  else fieldKeys = devFieldKeys();

  if (isProd && !e.DATABASE_URL) throw new Error("DATABASE_URL is required in production");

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

  return {
    env,
    appUrl,
    appName: e.APP_NAME ?? "Date Feedback",
    databaseUrl: e.DATABASE_URL ?? null,
    pgliteDataDir: e.PGLITE_DATA_DIR ?? (env === "test" ? "memory://" : ".data/pglite"),
    fieldKeys,
    cronSecret: e.CRON_SECRET ?? null,
    llm: {
      provider: llmProvider,
      interviewModel: e.LLM_INTERVIEW_MODEL ?? DEFAULT_MODEL,
      extractionModel: e.LLM_EXTRACTION_MODEL ?? DEFAULT_MODEL,
      interviewEffort: pickEnum(e.LLM_INTERVIEW_EFFORT, efforts, "low", "LLM_INTERVIEW_EFFORT"),
      extractionEffort: pickEnum(e.LLM_EXTRACTION_EFFORT, efforts, "medium", "LLM_EXTRACTION_EFFORT"),
      interviewTimeoutMs: timeout,
    },
    email: {
      provider: emailProvider,
      from: e.EMAIL_FROM ?? "Date Feedback <no-reply@localhost>",
      resendApiKey: e.RESEND_API_KEY ?? null,
    },
    oauth: { google, apple },
    runJobsInProcess: e.RUN_JOBS_IN_PROCESS ? e.RUN_JOBS_IN_PROCESS === "true" : !e.DATABASE_URL && env !== "test",
    clientIpHeader: e.CLIENT_IP_HEADER?.toLowerCase() ?? null,
  };
}
