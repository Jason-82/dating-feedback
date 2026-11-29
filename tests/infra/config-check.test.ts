import { describe, expect, it } from "vitest";
import { checkDeploymentConfig, type ConnectionCheck, type HostAddresses } from "@/server/config-check";

/**
 * The settings check that runs first in the Vercel build (scripts/check-config.ts). Lookups and
 * connections are stand-ins here, except the one test that connects to a port on this machine
 * that nothing answers: nothing leaves the machine.
 */

const PASSWORD = "pw-sentinel-123";
const POOLER_HOST = "aws-0-us-east-2.pooler.supabase.com";
const DIRECT_HOST = "db.abcdefghijklmnop.supabase.co";
const RUNTIME = `postgresql://postgres.abcdefghijklmnop:${PASSWORD}@${POOLER_HOST}:6543/postgres`;
const MIGRATION = `postgresql://postgres.abcdefghijklmnop:${PASSWORD}@${POOLER_HOST}:5432/postgres`;

/** The test environment's settings on Vercel, as the founder's project has them. */
const ON_VERCEL: Record<string, string> = {
  VERCEL: "1",
  APP_ENV: "staging",
  APP_URL: "https://date-feedback-test.vercel.app",
  FIELD_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 4).toString("base64")}`,
  ANTHROPIC_API_KEY: "sk-ant-sentinel-key",
  CRON_SECRET: "cron-sentinel-secret",
  STAGING_PASSCODE: "long enough passcode",
  DATABASE_URL: RUNTIME,
  DATABASE_MIGRATION_URL: MIGRATION,
};

/** Hosts with an IPv4 address unless listed as IPv6-only or missing; records every lookup. */
function fakeResolver(options: { ipv6Only?: string[]; missing?: string[]; failing?: string[] } = {}) {
  const looked: string[] = [];
  const hostAddresses: HostAddresses = async (host) => {
    looked.push(host);
    if (options.failing?.includes(host)) return { lookupFailed: "EAI_AGAIN" };
    if (options.ipv6Only?.includes(host)) return { ipv4: false, ipv6: true };
    if (options.missing?.includes(host)) return { ipv4: false, ipv6: false };
    return { ipv4: true, ipv6: false };
  };
  return { hostAddresses, looked };
}

/** Connections that succeed, or fail with the given code; records every URL tried. */
function fakeConnect(failure?: { errorClass: string; code: string | null }) {
  const tried: string[] = [];
  const connect: ConnectionCheck = async (url) => {
    tried.push(url);
    return failure ? { ok: false, ...failure } : { ok: true };
  };
  return { connect, tried };
}

function expectNoValues(text: string) {
  for (const value of [PASSWORD, "abcdefghijklmnop", POOLER_HOST, "sk-ant-sentinel-key", "cron-sentinel-secret", "long enough passcode"]) {
    expect(text).not.toContain(value);
  }
}

describe("the settings check before a Vercel build", () => {
  it("passes the founder's settings: pooler URLs with IPv4 addresses, and an app URL that connects", async () => {
    const resolver = fakeResolver();
    const connection = fakeConnect();
    const check = await checkDeploymentConfig(ON_VERCEL, { hostAddresses: resolver.hostAddresses, connect: connection.connect });
    expect(check).toEqual({ problems: [], notes: [] });
    expect(resolver.looked).toEqual([POOLER_HOST, POOLER_HOST]);
    // Only the app's URL: the migration, next in the build, connects with its own.
    expect(connection.tried).toEqual([RUNTIME]);
  });

  it("refuses Supabase's direct host, which Vercel can't reach over IPv4, and says which string to copy for each variable", async () => {
    const direct = (port: number) => `postgresql://postgres:${PASSWORD}@${DIRECT_HOST}:${port}/postgres`;
    const resolver = fakeResolver({ ipv6Only: [DIRECT_HOST] });
    const connection = fakeConnect();
    const check = await checkDeploymentConfig(
      { ...ON_VERCEL, DATABASE_URL: direct(6543), DATABASE_MIGRATION_URL: direct(5432) },
      { hostAddresses: resolver.hostAddresses, connect: connection.connect },
    );
    expect(check.problems).toHaveLength(2);
    const [runtime, migration] = check.problems;
    expect(runtime).toMatch(/^DATABASE_URL: its host has only an IPv6 address, and Vercel connects over IPv4 only/);
    expect(runtime).toContain("That is Supabase's direct connection (or its dedicated pooler), not the shared pooler.");
    expect(runtime).toContain("copy the Session pooler string (its host ends in pooler.supabase.com)");
    expect(runtime).toContain("then change its port from 5432 to 6543.");
    expect(migration).toMatch(/^DATABASE_MIGRATION_URL: /);
    expect(migration).toContain("and keep its port 5432.");
    // A host it can't reach isn't tried.
    expect(connection.tried).toEqual([]);
    expectNoValues(check.problems.join("\n"));
    expect(check.problems.join("\n")).not.toContain(DIRECT_HOST);
  });

  it("refuses a host name that doesn't exist", async () => {
    const check = await checkDeploymentConfig(ON_VERCEL, { hostAddresses: fakeResolver({ missing: [POOLER_HOST] }).hostAddresses, connect: fakeConnect().connect });
    expect(check.problems).toEqual([
      expect.stringMatching(/^DATABASE_URL: its host name doesn't exist\. In Supabase, open Connect/),
      expect.stringMatching(/^DATABASE_MIGRATION_URL: its host name doesn't exist\./),
    ]);
  });

  it("only notes a lookup that failed, and still tries the connection", async () => {
    const connection = fakeConnect();
    const check = await checkDeploymentConfig(ON_VERCEL, {
      hostAddresses: fakeResolver({ failing: [POOLER_HOST] }).hostAddresses,
      connect: connection.connect,
    });
    expect(check.problems).toEqual([]);
    expect(check.notes[0]).toBe("DATABASE_URL: its host couldn't be looked up from the build machine (EAI_AGAIN), so its address wasn't checked.");
    expect(connection.tried).toEqual([RUNTIME]);
  });

  it("notes an app URL on the pooler's session port, which works but can run out of connections on Vercel", async () => {
    const check = await checkDeploymentConfig({ ...ON_VERCEL, DATABASE_URL: MIGRATION }, { hostAddresses: fakeResolver().hostAddresses, connect: fakeConnect().connect });
    expect(check.problems).toEqual([]);
    expect(check.notes).toEqual([expect.stringMatching(/^DATABASE_URL uses port 5432, the Supabase pooler's session mode\. Use port 6543/)]);
  });

  it("refuses an app URL the database turns away, naming the reason by its code", async () => {
    const cases: [{ errorClass: string; code: string | null }, string][] = [
      [{ errorClass: "DatabaseError", code: "28P01" }, "the database refused the password (28P01)"],
      [
        { errorClass: "DatabaseError", code: "XX000" },
        "the database or its pooler refused it; with Supabase's pooler the user name must be postgres.<project>, as Supabase shows it (XX000)",
      ],
      [{ errorClass: "Error", code: "timeout" }, "no connection within 10 seconds (timeout)"],
      [{ errorClass: "SomethingElse", code: null }, "the error was SomethingElse"],
    ];
    for (const [failure, reason] of cases) {
      const check = await checkDeploymentConfig(ON_VERCEL, { hostAddresses: fakeResolver().hostAddresses, connect: fakeConnect(failure).connect });
      expect(check.problems).toEqual([`DATABASE_URL: the app couldn't connect to the database: ${reason}. ${supabaseFix("runtime")}`]);
    }
  });

  it("checks a migration URL that falls back to the app's once, and ignores the integration's unused URLs", async () => {
    const resolver = fakeResolver({ ipv6Only: [DIRECT_HOST] });
    const fallback = { ...ON_VERCEL, DATABASE_MIGRATION_URL: "" };
    expect(await checkDeploymentConfig(fallback, { hostAddresses: resolver.hostAddresses, connect: fakeConnect().connect })).toEqual({ problems: [], notes: [] });
    expect(resolver.looked).toEqual([POOLER_HOST]);

    // The Supabase integration's direct URL, overridden by our own variables, is never looked at.
    resolver.looked.length = 0;
    const withIntegration = { ...ON_VERCEL, POSTGRES_URL: `postgresql://postgres:${PASSWORD}@${DIRECT_HOST}:6543/postgres`, POSTGRES_URL_NON_POOLING: `postgresql://postgres:${PASSWORD}@${DIRECT_HOST}:5432/postgres` };
    expect(await checkDeploymentConfig(withIntegration, { hostAddresses: resolver.hostAddresses, connect: fakeConnect().connect })).toEqual({ problems: [], notes: [] });
    expect(resolver.looked).toEqual([POOLER_HOST, POOLER_HOST]);
  });

  it("reports what loadConfig refuses together with the database's problems", async () => {
    const check = await checkDeploymentConfig(
      { ...ON_VERCEL, STAGING_PASSCODE: "four", DATABASE_URL: `postgresql://postgres:${PASSWORD}@${DIRECT_HOST}:6543/postgres` },
      { hostAddresses: fakeResolver({ ipv6Only: [DIRECT_HOST] }).hostAddresses, connect: fakeConnect().connect },
    );
    expect(check.problems[0]).toBe("STAGING_PASSCODE is required in staging, at least 8 characters long");
    expect(check.problems[1]).toMatch(/^DATABASE_URL: its host has only an IPv6 address/);
    expect(check.problems).toHaveLength(2);
  });

  it("refuses a field key the app couldn't use, naming the key id only", async () => {
    const check = await checkDeploymentConfig({ ...ON_VERCEL, FIELD_ENCRYPTION_KEYS: `k1:${Buffer.alloc(16, 9).toString("base64")}` }, {
      hostAddresses: fakeResolver().hostAddresses,
      connect: fakeConnect().connect,
    });
    expect(check.problems).toEqual(['Field key "k1" must be 32 bytes, got 16']);
  });

  it("looks nothing up and connects nowhere off Vercel", async () => {
    const resolver = fakeResolver();
    const connection = fakeConnect({ errorClass: "Error", code: "ECONNREFUSED" });
    const check = await checkDeploymentConfig({ ...ON_VERCEL, VERCEL: "" }, { hostAddresses: resolver.hostAddresses, connect: connection.connect });
    expect(check).toEqual({ problems: [], notes: [] });
    expect(resolver.looked).toEqual([]);
    expect(connection.tried).toEqual([]);
  });

  it("really connects: a refused connection is named by its code, and nothing about the URL is printed", async () => {
    // Port 1 on this machine refuses at once. A server on this machine isn't looked up.
    const url = `postgres://user_sentinel:${PASSWORD}@127.0.0.1:1/app`;
    const check = await checkDeploymentConfig({ ...ON_VERCEL, DATABASE_URL: url, DATABASE_MIGRATION_URL: "" });
    expect(check.problems).toEqual([
      "DATABASE_URL: the app couldn't connect to the database: nothing answered at its host and port (ECONNREFUSED). Check the connection string.",
    ]);
    expectNoValues(check.problems.join("\n"));
    expect(check.problems.join("\n")).not.toContain("user_sentinel");
  });
});

function supabaseFix(role: "runtime" | "migration"): string {
  const port = role === "runtime" ? "then change its port from 5432 to 6543" : "and keep its port 5432";
  return `In Supabase, open Connect and copy the Session pooler string (its host ends in pooler.supabase.com), put the database password in place of [YOUR-PASSWORD], ${port}.`;
}
