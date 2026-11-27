import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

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
  /** The kid new values are encrypted with. */
  readonly activeKid: string;
}

const VERSION = "v1";
const KID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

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

  return {
    activeKid: active.kid,
    encrypt,
    decrypt,
    encryptJson: (value, aad) => encrypt(JSON.stringify(value), aad),
    decryptJson: <T>(envelope: string, aad: FieldAad) => JSON.parse(decrypt(envelope, aad)) as T,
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
