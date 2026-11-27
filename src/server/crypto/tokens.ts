import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** Feedback link tokens: 128-bit random values (spec: Security). */
export const LINK_TOKEN_BYTES = 16;
/** Session, magic-link and responder resume tokens. */
export const SECRET_TOKEN_BYTES = 32;

/** A URL-safe random token (base64url, no padding). */
export function randomToken(bytes: number = SECRET_TOKEN_BYTES): string {
  return randomBytes(bytes).toString("base64url");
}

/**
 * Tokens are stored only as a SHA-256 hash. The tokens are high-entropy random values,
 * so a fast hash is enough: there is nothing to brute-force.
 */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Cheap shape check before touching the database: right alphabet and the exact length for `bytes`. */
export function isWellFormedToken(token: string, bytes: number): boolean {
  const expectedLength = Math.ceil((bytes * 8) / 6);
  return token.length === expectedLength && /^[A-Za-z0-9_-]+$/.test(token);
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}
