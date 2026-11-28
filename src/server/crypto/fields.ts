import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";

/**
 * Field-level encryption for sensitive columns (date labels, transcripts, paraphrases,
 * safety details). AES-256-GCM with a random 96-bit IV per value.
 *
 * Every ciphertext is bound to where it lives through the GCM additional authenticated
 * data (AAD): `table:column:rowId`. A value copied into another row or column fails to
 * decrypt, so a database-level attacker can't swap one requester's label into another's row.
 *
 * Envelope format (all parts base64url): `v1.<kid>.<iv>.<ciphertext>.<tag>`.
 * The key ring's first key encrypts; any key in the ring can decrypt, which allows rotation.
 *
 * The same ring also keys `keyedHash`, which rate limits and the self-answering check use to match
 * an IP address, cookie or email across app instances without storing it.
 */

export interface FieldAad {
  table: string;
  column: string;
  id: string;
}

export interface FieldKey {
  kid: string;
  key: Buffer;
}

export interface FieldCrypto {
  encrypt(plaintext: string, aad: FieldAad): string;
  decrypt(envelope: string, aad: FieldAad): string;
  encryptJson(value: unknown, aad: FieldAad): string;
  decryptJson<T>(envelope: string, aad: FieldAad): T;
  /**
   * HMAC-SHA-256 of `value` under a secret derived from the newest key, as base64url. Every app
   * instance with the same key ring gets the same result, so it can key shared state (rate-limit
   * buckets, the self-answering check) by an IP address, cookie or email without storing it, and
   * without the key the result can't be reversed by hashing guesses (a bare hash of an IPv4 address
   * falls to a 2^32 search). `namespace` (lower case, digits, "-" and ":") separates purposes: the
   * same value hashes differently in each.
   */
  keyedHash(namespace: string, value: string): string;
  /** The kid new values are encrypted with. */
  readonly activeKid: string;
}

const VERSION = "v1";
const KID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * HKDF info for the keyed-hash secret. Deriving a separate secret keeps the HMAC and AES-GCM from
 * ever sharing key material. Rotating the newest key (or changing this label) changes every keyed
 * hash: rate-limit windows and the self-answering memory start over, which only forgets.
 */
const KEYED_HASH_LABEL = "dating-feedback/keyed-hash/v1";
const NAMESPACE_PATTERN = /^[a-z][a-z0-9-]*(?::[a-z0-9-]+)*$/;

export class FieldDecryptError extends Error {
  constructor(reason: string) {
    super(`Field decryption failed: ${reason}`);
    this.name = "FieldDecryptError";
  }
}

function aadString(aad: FieldAad): Buffer {
  if (!aad.table || !aad.column || !aad.id) {
    throw new Error("Field AAD requires table, column and id");
  }
  return Buffer.from(`${aad.table}:${aad.column}:${aad.id}`, "utf8");
}

export function createFieldCrypto(keys: FieldKey[]): FieldCrypto {
  if (keys.length === 0) throw new Error("Field key ring is empty");
  const byKid = new Map<string, Buffer>();
  for (const { kid, key } of keys) {
    if (!KID_PATTERN.test(kid)) throw new Error(`Invalid field key id "${kid}"`);
    if (key.length !== 32) throw new Error(`Field key "${kid}" must be 32 bytes, got ${key.length}`);
    if (byKid.has(kid)) throw new Error(`Duplicate field key id "${kid}"`);
    byKid.set(kid, key);
  }
  const active = keys[0]!;

  function encrypt(plaintext: string, aad: FieldAad): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", active.key, iv);
    cipher.setAAD(aadString(aad));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      VERSION,
      active.kid,
      iv.toString("base64url"),
      ciphertext.toString("base64url"),
      tag.toString("base64url"),
    ].join(".");
  }

  function decrypt(envelope: string, aad: FieldAad): string {
    const parts = envelope.split(".");
    if (parts.length !== 5) throw new FieldDecryptError("malformed envelope");
    const [version, kid, ivPart, ctPart, tagPart] = parts as [string, string, string, string, string];
    if (version !== VERSION) throw new FieldDecryptError(`unknown version ${version}`);
    const key = byKid.get(kid);
    if (!key) throw new FieldDecryptError(`unknown key id ${kid}`);
    const iv = Buffer.from(ivPart, "base64url");
    const tag = Buffer.from(tagPart, "base64url");
    if (iv.length !== 12 || tag.length !== 16) throw new FieldDecryptError("bad iv or tag length");
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(aadString(aad));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(Buffer.from(ctPart, "base64url")), decipher.final()]).toString(
        "utf8",
      );
    } catch {
      throw new FieldDecryptError("authentication failed");
    }
  }

  const keyedHashSecret = Buffer.from(hkdfSync("sha256", active.key, Buffer.alloc(0), KEYED_HASH_LABEL, 32));

  function keyedHash(namespace: string, value: string): string {
    if (!NAMESPACE_PATTERN.test(namespace)) throw new Error("Invalid keyed-hash namespace");
    // The namespace can't contain NUL, so the NUL after it keeps every (namespace, value) pair distinct.
    return createHmac("sha256", keyedHashSecret).update(`${namespace}\u0000`, "utf8").update(value, "utf8").digest("base64url");
  }

  return {
    activeKid: active.kid,
    encrypt,
    decrypt,
    encryptJson: (value, aad) => encrypt(JSON.stringify(value), aad),
    decryptJson: <T>(envelope: string, aad: FieldAad) => JSON.parse(decrypt(envelope, aad)) as T,
    keyedHash,
  };
}

/**
 * Parses FIELD_ENCRYPTION_KEYS: a comma-separated list of `kid:base64key` entries, newest first.
 * Generate a key with `npm run keys:generate`.
 */
export function parseFieldKeyRing(spec: string): FieldKey[] {
  return spec
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf(":");
      if (idx <= 0) throw new Error("FIELD_ENCRYPTION_KEYS entries must look like kid:base64key");
      const kid = entry.slice(0, idx);
      const key = Buffer.from(entry.slice(idx + 1), "base64");
      return { kid, key };
    });
}
