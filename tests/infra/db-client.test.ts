import pg from "pg";
import { describe, expect, it } from "vitest";
import { openDatabase, pgConnection, POOL_LIMITS } from "@/server/db/client";
import { createMemoryLogger } from "@/server/logger";

// The shape of the integration's POSTGRES_URL: Supabase's transaction pooler, sslmode=require.
const SUPABASE_POOLER = "postgres://postgres.abcdefgh:pw@aws-0-us-east-2.pooler.supabase.com:6543/postgres?sslmode=require&supa=base-pooler.x";
const CA = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";

/** The `ssl` option node-postgres ends up with for this pool config: what it will actually do. */
function effectiveSsl(config: { connectionString: string; ssl: unknown }): unknown {
  const client = new pg.Client(config as pg.ClientConfig) as unknown as { connectionParameters: { ssl: unknown } };
  return client.connectionParameters.ssl;
}

describe("connecting to Postgres (db/client.ts)", () => {
  it("encrypts a remote connection without verifying it when no CA is given", () => {
    const connection = pgConnection(SUPABASE_POOLER, null);
    expect(connection).toEqual({
      connectionString: "postgres://postgres.abcdefgh:pw@aws-0-us-east-2.pooler.supabase.com:6543/postgres?supa=base-pooler.x",
      ssl: { rejectUnauthorized: false },
      verified: false,
      tlsDisabled: false,
    });
    expect(effectiveSsl(connection)).toEqual({ rejectUnauthorized: false });
  });

  it("verifies the server against DATABASE_SSL_CA when it is set", () => {
    const connection = pgConnection(SUPABASE_POOLER, CA);
    expect(connection.ssl).toEqual({ ca: CA, rejectUnauthorized: true });
    expect(connection.verified).toBe(true);
    expect(effectiveSsl(connection)).toEqual({ ca: CA, rejectUnauthorized: true });
  });

  it("removes the URL's own ssl parameters, which node-postgres would otherwise let override the ssl option", () => {
    // Left in, an sslmode replaces the option with verify-full against Node's default trust store
    // (node-postgres reads Supabase's sslmode=require that way too, with a deprecation warning).
    const leftIn = SUPABASE_POOLER.replace("sslmode=require", "sslmode=verify-full");
    expect(effectiveSsl({ connectionString: leftIn, ssl: { rejectUnauthorized: false } })).toEqual({});

    const url = "postgres://u:pw@db.example.com:5432/app?sslmode=verify-full&ssl=true&sslrootcert=/tmp/x.crt&sslnegotiation=direct&uselibpqcompat=true&application_name=app";
    const connection = pgConnection(url, null);
    expect(connection.connectionString).toBe("postgres://u:pw@db.example.com:5432/app?application_name=app");
    expect(effectiveSsl(connection)).toEqual({ rejectUnauthorized: false });
  });

  it("uses no TLS for a server on this machine", () => {
    for (const url of [
      "postgres://app:app@localhost:5432/app?sslmode=require",
      "postgres://app:app@127.0.0.1:5432/app",
      "postgres://app:app@[::1]:5432/app",
      "postgres:///app?host=/var/run/postgresql",
      "postgres://%2Fvar%2Frun%2Fpostgresql/app",
    ]) {
      expect(pgConnection(url, CA)).toMatchObject({ ssl: false, verified: false, tlsDisabled: false });
    }
  });

  it("honours sslmode=disable, the one opt-out, for a server on a private network without TLS", () => {
    for (const url of [
      "postgres://app:pw@db:5432/app?sslmode=disable",
      "postgres://app:pw@my-db.internal:5432/app?sslmode=disable",
      "postgres://app:pw@postgres.railway.internal:5432/railway?sslmode=disable",
    ]) {
      const connection = pgConnection(url, null);
      expect(connection).toEqual({ connectionString: url.replace("?sslmode=disable", ""), ssl: false, verified: false, tlsDisabled: true });
      expect(effectiveSsl(connection)).toBe(false);
      // A CA doesn't turn it back on: the URL said no TLS.
      expect(pgConnection(url, CA)).toMatchObject({ ssl: false, tlsDisabled: true });
    }
  });

  it("still removes the other ssl parameters with sslmode=disable, and turns no other value into an opt-out", () => {
    const disabled = pgConnection("postgres://u:pw@db.internal:5432/app?ssl=true&sslmode=disable&sslrootcert=/tmp/x.crt&application_name=app", null);
    expect(disabled).toEqual({ connectionString: "postgres://u:pw@db.internal:5432/app?application_name=app", ssl: false, verified: false, tlsDisabled: true });
    expect(effectiveSsl(disabled)).toBe(false);
    for (const query of ["ssl=false", "ssl=0", "sslmode=allow", "sslmode=prefer", "sslmode=DISABLE"]) {
      const connection = pgConnection(`postgres://u:pw@db.internal:5432/app?${query}`, null);
      expect(connection).toEqual({ connectionString: "postgres://u:pw@db.internal:5432/app", ssl: { rejectUnauthorized: false }, verified: false, tlsDisabled: false });
    }
  });

  it("keeps a Unix-socket URL with a user, which node-postgres accepts though a WHATWG URL can't hold it", () => {
    const connection = pgConnection("postgres://app@/app?host=/var/run/postgresql&sslmode=require", null);
    expect(connection).toEqual({ connectionString: "postgres://app@/app?host=%2Fvar%2Frun%2Fpostgresql", ssl: false, verified: false, tlsDisabled: false });
    const client = new pg.Client({ connectionString: connection.connectionString, ssl: connection.ssl });
    expect({ host: client.host, user: client.user, database: client.database }).toEqual({ host: "/var/run/postgresql", user: "app", database: "app" });
  });

  it("refuses a URL it can't parse without repeating it, since it holds a password", () => {
    let error: unknown;
    try {
      pgConnection("postgres://app:secret-password@db.example.com:port/app", null);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("The database URL can't be parsed");
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain("secret-password");
  });

  it("keeps a small pool with a short idle timeout, for many short-lived serverless instances", () => {
    expect(POOL_LIMITS.max).toBeLessThanOrEqual(3);
    expect(POOL_LIMITS.idleTimeoutMillis).toBeLessThanOrEqual(10_000);
  });

  it("warns once, with no detail, when a remote connection isn't verified or isn't encrypted; never for a verified or local one", async () => {
    const opened = async (databaseUrl: string, sslCa: string | null) => {
      const logger = createMemoryLogger();
      // A pool connects on its first query, so nothing here reaches the network.
      const handle = await openDatabase({ databaseUrl, pgliteDataDir: "memory://", sslCa, logger });
      await handle.close();
      expect(handle.kind).toBe("pg");
      return logger.entries;
    };
    expect(await opened(SUPABASE_POOLER, null)).toEqual([{ level: "warn", event: "database_tls_unverified", fields: {} }]);
    expect(await opened(SUPABASE_POOLER, CA)).toEqual([]);
    expect(await opened("postgres://app:app@localhost:5432/app", null)).toEqual([]);
    expect(await opened("postgres://app:pw@db:5432/app?sslmode=disable", null)).toEqual([{ level: "warn", event: "database_tls_disabled", fields: {} }]);
    expect(await opened("postgres://app:pw@db:5432/app?sslmode=disable", CA)).toEqual([{ level: "warn", event: "database_tls_disabled", fields: {} }]);
    expect(await opened("postgres://app:app@localhost:5432/app?sslmode=disable", null)).toEqual([]);
  });
});
