import { createHmac, hkdfSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCrypto } from "@/server/crypto/fields";
import { createTestContext, type TestContext } from "../helpers/context";

/**
 * ctx.crypto.keyedHash keys the shared rate-limit buckets and self-answering signals. On a serverless
 * host every instance builds its own context, so the hash must depend only on the key ring.
 */
describe("keyed hashes", () => {
  const OTHER_KEYS = `other:${Buffer.alloc(32, 5).toString("base64")}`;
  let first: TestContext;
  let second: TestContext;
  let otherKeys: TestContext;
  beforeAll(async () => {
    [first, second, otherKeys] = await Promise.all([
      createTestContext(),
      createTestContext(),
      createTestContext({ env: { FIELD_ENCRYPTION_KEYS: OTHER_KEYS } }),
    ]);
  });
  afterAll(async () => {
    await Promise.all([first.close(), second.close(), otherKeys.close()]);
  });

  it("is the same in two app contexts with the same key ring (the dev key in tests), and differs under another key", () => {
    const value = "198.51.100.20";
    expect(first.ctx.crypto.keyedHash("magic-link:ip", value)).toBe(second.ctx.crypto.keyedHash("magic-link:ip", value));
    expect(first.ctx.crypto.keyedHash("magic-link:ip", value)).not.toBe(otherKeys.ctx.crypto.keyedHash("magic-link:ip", value));
  });

  it("depends only on the newest key, so adding an old key to the ring changes nothing", () => {
    const newest = { kid: "b", key: Buffer.alloc(32, 2) };
    const older = { kid: "a", key: Buffer.alloc(32, 1) };
    const hash = (keys: (typeof newest)[]) => createFieldCrypto(keys).keyedHash("grouping", "value");
    expect(hash([newest, older])).toBe(hash([newest]));
    expect(hash([older, newest])).not.toBe(hash([newest, older]));
  });

  it("is HMAC-SHA-256 under a secret derived by HKDF with a fixed label, never the encryption key itself", () => {
    const key = Buffer.alloc(32, 3);
    const crypto = createFieldCrypto([{ kid: "k", key }]);
    const secret = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), "dating-feedback/keyed-hash/v1", 32));
    const expected = createHmac("sha256", secret).update("responder-budget\u0000link:net:198.51.100.20").digest("base64url");
    // Pinned: a change here changes every key in the shared tables (windows and the self-answering memory start over).
    expect(crypto.keyedHash("responder-budget", "link:net:198.51.100.20")).toBe(expected);
    const underRawKey = createHmac("sha256", key).update("responder-budget\u0000link:net:198.51.100.20").digest("base64url");
    expect(expected).not.toBe(underRawKey);
  });

  it("separates namespaces, returns base64url and never contains the value", () => {
    const crypto = first.ctx.crypto;
    const email = "alex@example.com";
    const hash = crypto.keyedHash("magic-link:email:requester", email);
    expect(hash).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hash).not.toContain("alex");
    expect(crypto.keyedHash("magic-link:email:staff", email)).not.toBe(hash);
    // The separator keeps (namespace, value) pairs apart even when their concatenations match.
    expect(crypto.keyedHash("grouping", "a:b")).not.toBe(crypto.keyedHash("grouping:a", "b"));
  });

  it("refuses a namespace outside its pattern", () => {
    for (const namespace of ["", "Upper", "with space", "nul\u0000", "trailing:"]) {
      expect(() => first.ctx.crypto.keyedHash(namespace, "x")).toThrow("Invalid keyed-hash namespace");
    }
  });
});
