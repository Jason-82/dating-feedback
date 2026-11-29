import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createFieldCrypto, FieldDecryptError, parseFieldKeyRing } from "@/server/crypto/fields";
import { hashToken, isWellFormedToken, LINK_TOKEN_BYTES, randomToken } from "@/server/crypto/tokens";
import { users } from "@/server/db/schema";
import { claimDueJobs, completeJob, enqueueJob, failJob } from "@/server/jobs/queue";
import { scrubFields } from "@/server/logger";
import { createTestContext, type TestContext } from "../helpers/context";

describe("field encryption", () => {
  const crypto = createFieldCrypto([{ kid: "a", key: Buffer.alloc(32, 7) }]);
  const aad = { table: "dates", column: "label", id: "11111111-1111-1111-1111-111111111111" };

  it("round-trips and binds ciphertext to its row", () => {
    const env = crypto.encrypt("Sam, Nov 21", aad);
    expect(env.startsWith("v1.a.")).toBe(true);
    expect(crypto.decrypt(env, aad)).toBe("Sam, Nov 21");
    expect(() => crypto.decrypt(env, { ...aad, id: "22222222-2222-2222-2222-222222222222" })).toThrow(FieldDecryptError);
    expect(() => crypto.decrypt(env, { ...aad, column: "other" })).toThrow(FieldDecryptError);
  });

  it("supports key rotation: old values still decrypt", () => {
    const old = crypto.encrypt("x", aad);
    const rotated = createFieldCrypto([
      { kid: "b", key: Buffer.alloc(32, 9) },
      { kid: "a", key: Buffer.alloc(32, 7) },
    ]);
    expect(rotated.decrypt(old, aad)).toBe("x");
    expect(rotated.encrypt("y", aad).startsWith("v1.b.")).toBe(true);
  });

  it("parses the key ring env format", () => {
    const keys = parseFieldKeyRing(`k1:${Buffer.alloc(32, 1).toString("base64")}, k0:${Buffer.alloc(32, 2).toString("base64")}`);
    expect(keys.map((k) => k.kid)).toEqual(["k1", "k0"]);
  });
});

describe("tokens", () => {
  it("makes 128-bit link tokens and hashes them", () => {
    const token = randomToken(LINK_TOKEN_BYTES);
    expect(isWellFormedToken(token, LINK_TOKEN_BYTES)).toBe(true);
    expect(hashToken(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(isWellFormedToken(`${token}x`, LINK_TOKEN_BYTES)).toBe(false);
  });
});

describe("logger scrubbing", () => {
  it("drops content-like fields", () => {
    expect(scrubFields({ transcript: "x", label: "y", email: "a@b", request_id: "r1", count: 2 })).toEqual({
      request_id: "r1",
      count: 2,
    });
  });
});

describe("database and job queue", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset();
  });
  afterAll(async () => {
    await t.close();
  });

  it("migrates and enforces check constraints", async () => {
    const id = crypto.randomUUID();
    await t.ctx.db.insert(users).values({ id, email: "a@example.com", authProvider: "email", createdAt: t.clock.now() });
    const [row] = await t.ctx.db.select().from(users).where(eq(users.id, id));
    expect(row?.status).toBe("active");
    await expect(
      t.ctx.db.insert(users).values({ id: crypto.randomUUID(), email: "b@example.com", authProvider: "myspace", createdAt: t.clock.now() }),
    ).rejects.toThrow();
  });

  it("enqueues idempotently, claims due jobs, retries with backoff", async () => {
    const a = await enqueueJob(t.ctx, { kind: "monthly_reports", payload: { period: "2026-12" }, dedupeKey: "reports:2026-12" });
    const b = await enqueueJob(t.ctx, { kind: "monthly_reports", payload: { period: "2026-12" }, dedupeKey: "reports:2026-12" });
    expect(a.created).toBe(true);
    expect(b).toEqual({ id: a.id, created: false });

    await enqueueJob(t.ctx, { kind: "sweep_stale_interviews", runAt: new Date(t.clock.now().getTime() + 60_000) });
    const claimed = await claimDueJobs(t.ctx, { limit: 10 });
    expect(claimed.map((j) => j.kind)).toEqual(["monthly_reports"]);
    expect(claimed[0]!.attempts).toBe(1);
    expect(await claimDueJobs(t.ctx, { limit: 10 })).toEqual([]);

    expect(await failJob(t.ctx, claimed[0]!, "TypeError")).toBe("retrying");
    expect(await claimDueJobs(t.ctx, { limit: 10 })).toEqual([]);
    t.clock.advance(31_000);
    const again = await claimDueJobs(t.ctx, { limit: 10 });
    expect(again.map((j) => j.id)).toEqual([a.id]);
    expect(again[0]!.attempts).toBe(2);
    expect(await completeJob(t.ctx, again[0]!)).toBe(true);
    t.clock.advance(60_000);
    expect((await claimDueJobs(t.ctx, { limit: 10 })).map((j) => j.kind)).toEqual(["sweep_stale_interviews"]);
  });
});
