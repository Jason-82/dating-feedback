import { describe, expect, it } from "vitest";
import { LINKS_PER_30_DAYS, TEST_ENVIRONMENT_LINKS_PER_30_DAYS } from "@/lib/domain";
import { cookiesAreSecure } from "@/server/auth/sessions";
import {
  DEFAULT_MAX_LLM_CALLS_PER_HOUR,
  isDeployed,
  isStaging,
  isStagingEnv,
  loadConfig,
  loadDatabaseConfig,
  loadStagingStaffEmails,
} from "@/server/config";

const RUNTIME = "postgres://app.ref:pw@pooler.example.com:6543/postgres?sslmode=require";
const SESSION = "postgres://app.ref:pw@pooler.example.com:5432/postgres?sslmode=require";
const OWN = "postgresql://app:pw@db.example.com:5432/app";
const OWN_MIGRATION = "postgresql://owner:pw@db.example.com:5432/app";

/** Everything production requires, so a test can vary one setting at a time. */
const PRODUCTION = {
  APP_ENV: "production",
  APP_URL: "https://feedback.example.com",
  FIELD_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 1).toString("base64")}`,
  ANTHROPIC_API_KEY: "sk-test",
  EMAIL_PROVIDER: "resend",
  RESEND_API_KEY: "re-test",
  CRON_SECRET: "cron-test",
  DATABASE_URL: OWN,
};

const PEM = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ\n-----END CERTIFICATE-----\n";

describe("config: the database", () => {
  it("uses DATABASE_URL, else the Supabase–Vercel integration's POSTGRES_URL, else the embedded database", () => {
    expect(loadDatabaseConfig({ DATABASE_URL: OWN, POSTGRES_URL: RUNTIME }).databaseUrl).toBe(OWN);
    expect(loadDatabaseConfig({ POSTGRES_URL: RUNTIME }).databaseUrl).toBe(RUNTIME);
    expect(loadDatabaseConfig({ DATABASE_URL: "  ", POSTGRES_URL: RUNTIME }).databaseUrl).toBe(RUNTIME);
    expect(loadDatabaseConfig({}).databaseUrl).toBeNull();
  });

  it("migrates through DATABASE_MIGRATION_URL, else POSTGRES_URL_NON_POOLING, else the runtime URL", () => {
    expect(loadDatabaseConfig({ POSTGRES_URL: RUNTIME, POSTGRES_URL_NON_POOLING: SESSION, DATABASE_MIGRATION_URL: OWN_MIGRATION }).databaseMigrationUrl).toBe(
      OWN_MIGRATION,
    );
    expect(loadDatabaseConfig({ POSTGRES_URL: RUNTIME, POSTGRES_URL_NON_POOLING: SESSION }).databaseMigrationUrl).toBe(SESSION);
    expect(loadDatabaseConfig({ POSTGRES_URL: RUNTIME }).databaseMigrationUrl).toBe(RUNTIME);
    expect(loadDatabaseConfig({ DATABASE_URL: OWN }).databaseMigrationUrl).toBe(OWN);
    expect(loadDatabaseConfig({}).databaseMigrationUrl).toBeNull();
  });

  it("gives the app the same URLs as the scripts", () => {
    const config = loadConfig({ ...PRODUCTION, DATABASE_URL: undefined, POSTGRES_URL: RUNTIME, POSTGRES_URL_NON_POOLING: SESSION });
    expect(config).toMatchObject({ databaseUrl: RUNTIME, databaseMigrationUrl: SESSION, databaseSslCa: null });
  });

  it("needs none of the app's secrets to read the database settings, even in production", () => {
    expect(loadDatabaseConfig({ APP_ENV: "production", POSTGRES_URL: RUNTIME, POSTGRES_URL_NON_POOLING: SESSION })).toMatchObject({
      env: "production",
      databaseUrl: RUNTIME,
      databaseMigrationUrl: SESSION,
    });
    expect(() => loadConfig({ APP_ENV: "production", POSTGRES_URL: RUNTIME })).toThrow();
  });

  it("requires a database in production, and on Vercel whatever the environment", () => {
    expect(() => loadConfig({ ...PRODUCTION, DATABASE_URL: undefined })).toThrow("DATABASE_URL (or POSTGRES_URL) is required in production");
    expect(loadConfig({ ...PRODUCTION, DATABASE_URL: undefined, POSTGRES_URL: RUNTIME }).databaseUrl).toBe(RUNTIME);
    expect(() => loadConfig({ APP_ENV: "development", VERCEL: "1" })).toThrow("DATABASE_URL (or POSTGRES_URL) is required on Vercel");
    expect(loadConfig({ APP_ENV: "development", VERCEL: "1", POSTGRES_URL: RUNTIME }).databaseUrl).toBe(RUNTIME);
  });

  it("refuses a URL that isn't postgres://, naming the variable but never its value", () => {
    for (const [name, value] of [
      ["DATABASE_URL", "mysql://user:secret-password@db.example.com/app"],
      ["POSTGRES_URL", "not a url secret-password"],
      ["DATABASE_MIGRATION_URL", "https://user:secret-password@db.example.com"],
      ["POSTGRES_URL_NON_POOLING", "secret-password"],
    ] as const) {
      let message = "";
      try {
        loadDatabaseConfig({ [name]: value });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe(`${name} must be a postgres:// URL`);
    }
  });

  it("reads DATABASE_SSL_CA as PEM, given on one line with literal \\n sequences or not", () => {
    expect(loadDatabaseConfig({ DATABASE_SSL_CA: PEM.replace(/\n/g, "\\n") }).databaseSslCa?.trim()).toBe(PEM.trim());
    expect(loadDatabaseConfig({ DATABASE_SSL_CA: PEM }).databaseSslCa?.trim()).toBe(PEM.trim());
    expect(loadDatabaseConfig({}).databaseSslCa).toBeNull();
    expect(() => loadDatabaseConfig({ DATABASE_SSL_CA: "not a certificate" })).toThrow("DATABASE_SSL_CA must be a PEM certificate");
  });
});

describe("config: model calls and the self-answering check", () => {
  it(`caps model calls at ${DEFAULT_MAX_LLM_CALLS_PER_HOUR} an hour unless LLM_MAX_CALLS_PER_HOUR says otherwise`, () => {
    expect(loadConfig({}).llm.maxCallsPerHour).toBe(2000);
    expect(loadConfig({ LLM_MAX_CALLS_PER_HOUR: "150" }).llm.maxCallsPerHour).toBe(150);
    for (const bad of ["0", "-5", "1.5", "lots"]) {
      expect(() => loadConfig({ LLM_MAX_CALLS_PER_HOUR: bad })).toThrow("LLM_MAX_CALLS_PER_HOUR must be a whole number >= 1");
    }
  });

  it("keeps an interview turn's two model attempts inside the interview route's 60 seconds", () => {
    expect(loadConfig({}).llm.interviewTimeoutMs).toBe(15_000);
    expect(loadConfig({ LLM_INTERVIEW_TIMEOUT_MS: "25000" }).llm.interviewTimeoutMs).toBe(25_000);
    for (const bad of ["999", "25001", "60000", "soon"]) {
      expect(() => loadConfig({ LLM_INTERVIEW_TIMEOUT_MS: bad })).toThrow("LLM_INTERVIEW_TIMEOUT_MS must be a number of ms from 1000 to 25000");
    }
  });

  it("uses the network signal unless GROUPING_USE_NETWORK=false, which production refuses", () => {
    expect(loadConfig({}).grouping.useNetworkSignal).toBe(true);
    expect(loadConfig({ GROUPING_USE_NETWORK: "true" }).grouping.useNetworkSignal).toBe(true);
    expect(loadConfig({ GROUPING_USE_NETWORK: "false" }).grouping.useNetworkSignal).toBe(false);
    expect(loadConfig(PRODUCTION).grouping.useNetworkSignal).toBe(true);
    expect(() => loadConfig({ ...PRODUCTION, GROUPING_USE_NETWORK: "false" })).toThrow("GROUPING_USE_NETWORK can't be turned off in production");
    expect(() => loadConfig({ GROUPING_USE_NETWORK: "no" })).toThrow("GROUPING_USE_NETWORK must be true or false");
  });
});

describe("config: where jobs run", () => {
  it("runs them in the web process only with the embedded database, unless RUN_JOBS_IN_PROCESS says otherwise", () => {
    expect(loadConfig({ APP_ENV: "development" }).runJobsInProcess).toBe(true);
    expect(loadConfig({ APP_ENV: "development", DATABASE_URL: OWN }).runJobsInProcess).toBe(false);
    expect(loadConfig({ APP_ENV: "development", POSTGRES_URL: RUNTIME }).runJobsInProcess).toBe(false);
    expect(loadConfig({ APP_ENV: "development", DATABASE_URL: OWN, RUN_JOBS_IN_PROCESS: "true" }).runJobsInProcess).toBe(true);
    expect(loadConfig({ APP_ENV: "test" }).runJobsInProcess).toBe(false);
  });

  it("never runs them in the web process on Vercel, whatever RUN_JOBS_IN_PROCESS says", () => {
    expect(loadConfig({ APP_ENV: "development", VERCEL: "1", POSTGRES_URL: RUNTIME }).runJobsInProcess).toBe(false);
    expect(loadConfig({ APP_ENV: "development", VERCEL: "1", POSTGRES_URL: RUNTIME, RUN_JOBS_IN_PROCESS: "true" }).runJobsInProcess).toBe(false);
    expect(loadConfig({ ...PRODUCTION, VERCEL: "1", RUN_JOBS_IN_PROCESS: "true" }).runJobsInProcess).toBe(false);
  });
});

/** Everything the test environment requires (production's requirements, plus the passcode). */
const STAGING = {
  APP_ENV: "staging",
  APP_URL: "https://date-feedback-test.vercel.app",
  FIELD_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 2).toString("base64")}`,
  ANTHROPIC_API_KEY: "sk-test",
  CRON_SECRET: "cron-test",
  STAGING_PASSCODE: "long enough passcode",
  DATABASE_URL: RUNTIME,
};

describe("config: the test environment (APP_ENV=staging)", () => {
  it("starts with production's requirements plus a passcode, and turns on its own settings", () => {
    const config = loadConfig(STAGING);
    expect(config).toMatchObject({
      env: "staging",
      email: { provider: "outbox" },
      llm: { provider: "anthropic" },
      grouping: { useNetworkSignal: false },
      linksPer30Days: TEST_ENVIRONMENT_LINKS_PER_30_DAYS,
      staging: { passcode: "long enough passcode", staffEmails: [] },
      runJobsInProcess: false,
    });
    expect(TEST_ENVIRONMENT_LINKS_PER_30_DAYS).toBe(1000);
    expect(isDeployed(config)).toBe(true);
    expect(isStaging(config)).toBe(true);
    expect(cookiesAreSecure({ config })).toBe(true);
  });

  it("refuses to start without anything production refuses to start without", () => {
    const missing: [Record<string, string | undefined>, string][] = [
      [{ DATABASE_URL: undefined }, "DATABASE_URL (or POSTGRES_URL) is required in staging"],
      [{ FIELD_ENCRYPTION_KEYS: undefined }, "FIELD_ENCRYPTION_KEYS is required in staging (npm run keys:generate)"],
      [{ CRON_SECRET: undefined }, "CRON_SECRET is required in staging"],
      [{ APP_URL: "http://date-feedback-test.vercel.app" }, "APP_URL must be https in staging"],
      [{ APP_URL: undefined }, "APP_URL must be https in staging"],
      [{ ANTHROPIC_API_KEY: undefined }, "LLM_PROVIDER must be anthropic in staging"],
      [{ LLM_PROVIDER: "fake" }, "LLM_PROVIDER must be anthropic in staging"],
      [{ ANTHROPIC_API_KEY: undefined, LLM_PROVIDER: "anthropic" }, "ANTHROPIC_API_KEY is required in staging"],
    ];
    for (const [change, message] of missing) expect(() => loadConfig({ ...STAGING, ...change })).toThrow(message);
  });

  it("needs a passcode of at least 8 characters", () => {
    for (const passcode of [undefined, "", "   ", "seven77"]) {
      expect(() => loadConfig({ ...STAGING, STAGING_PASSCODE: passcode })).toThrow(
        "STAGING_PASSCODE is required in staging, at least 8 characters long",
      );
    }
    expect(loadConfig({ ...STAGING, STAGING_PASSCODE: " eight888 " }).staging?.passcode).toBe("eight888");
  });

  it("keeps every email in the outbox: it can't send through anything else", () => {
    for (const provider of ["resend", "console", "memory"]) {
      expect(() => loadConfig({ ...STAGING, EMAIL_PROVIDER: provider, RESEND_API_KEY: "re-test" })).toThrow("EMAIL_PROVIDER must be outbox in staging");
    }
    expect(loadConfig({ ...STAGING, EMAIL_PROVIDER: "outbox" }).email.provider).toBe("outbox");
  });

  it("reads STAFF_EMAILS lower-cased, once each, and never repeats an address in its error", () => {
    const config = loadConfig({ ...STAGING, STAFF_EMAILS: " Jason@Example.com, ops@example.com,,jason@example.com " });
    expect(config.staging?.staffEmails).toEqual(["jason@example.com", "ops@example.com"]);
    let message = "";
    try {
      loadConfig({ ...STAGING, STAFF_EMAILS: "jason@example.com, private-person-at-example.com" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe("STAFF_EMAILS must be a comma-separated list of email addresses");
  });

  it("leaves the network signal off unless GROUPING_USE_NETWORK=true turns it back on", () => {
    expect(loadConfig({ ...STAGING, GROUPING_USE_NETWORK: "true" }).grouping.useNetworkSignal).toBe(true);
    expect(loadConfig({ ...STAGING, GROUPING_USE_NETWORK: "false" }).grouping.useNetworkSignal).toBe(false);
  });

  it("can be recognized from APP_ENV alone, without throwing, for the banner and the migration script", () => {
    expect(isStagingEnv({ APP_ENV: "staging" })).toBe(true);
    expect(isStagingEnv({ APP_ENV: " staging " })).toBe(true);
    for (const env of [{}, { APP_ENV: "production" }, { APP_ENV: "development" }, { APP_ENV: "test" }, { APP_ENV: "nonsense" }, { NODE_ENV: "production" }]) {
      expect(isStagingEnv(env)).toBe(false);
    }
    expect(loadStagingStaffEmails({ APP_ENV: "staging", STAFF_EMAILS: "Jason@Example.com" })).toEqual(["jason@example.com"]);
    expect(loadStagingStaffEmails({ APP_ENV: "staging" })).toEqual([]);
    expect(loadStagingStaffEmails({ APP_ENV: "production", STAFF_EMAILS: "jason@example.com" })).toBeNull();
    expect(loadStagingStaffEmails({ STAFF_EMAILS: "jason@example.com" })).toBeNull();
  });
});

describe("config: production refuses the test environment's pieces", () => {
  it("throws at startup with a staging passcode or the outbox", () => {
    expect(() => loadConfig({ ...PRODUCTION, STAGING_PASSCODE: "long enough passcode" })).toThrow("STAGING_PASSCODE must not be set in production");
    expect(() => loadConfig({ ...PRODUCTION, EMAIL_PROVIDER: "outbox" })).toThrow("EMAIL_PROVIDER must be resend in production");
  });

  it("gets none of the test environment's settings", () => {
    const config = loadConfig({ ...PRODUCTION, STAFF_EMAILS: "jason@example.com" });
    expect(config).toMatchObject({ env: "production", staging: null, linksPer30Days: LINKS_PER_30_DAYS, grouping: { useNetworkSignal: true } });
    expect(isDeployed(config)).toBe(true);
    expect(isStaging(config)).toBe(false);
  });

  it("requires a cron secret and an Anthropic key, as the test environment does", () => {
    expect(() => loadConfig({ ...PRODUCTION, CRON_SECRET: undefined })).toThrow("CRON_SECRET is required in production");
    expect(() => loadConfig({ ...PRODUCTION, ANTHROPIC_API_KEY: undefined, LLM_PROVIDER: "anthropic" })).toThrow("ANTHROPIC_API_KEY is required in production");
  });

  it("leaves development as it was: nothing to set, no outbox, the staging variables ignored", () => {
    const config = loadConfig({ APP_ENV: "development", STAGING_PASSCODE: "long enough passcode", STAFF_EMAILS: "jason@example.com" });
    expect(config).toMatchObject({
      env: "development",
      staging: null,
      email: { provider: "console" },
      llm: { provider: "fake" },
      cronSecret: null,
      linksPer30Days: LINKS_PER_30_DAYS,
      grouping: { useNetworkSignal: true },
    });
    expect(isDeployed(config)).toBe(false);
    expect(cookiesAreSecure({ config })).toBe(false);
    for (const env of ["development", "test"]) {
      expect(() => loadConfig({ APP_ENV: env, EMAIL_PROVIDER: "outbox" })).toThrow(
        "EMAIL_PROVIDER=outbox is only for the test environment (APP_ENV=staging)",
      );
    }
  });
});
