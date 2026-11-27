import { randomBytes } from "node:crypto";

// Prints a new field-encryption key entry for FIELD_ENCRYPTION_KEYS.
// To rotate: put the new entry first and keep the old ones after it (comma-separated),
// so existing values still decrypt while new ones use the new key.
const kid = process.argv[2] ?? `k${new Date().toISOString().slice(0, 10).replaceAll("-", "")}`;
if (!/^[A-Za-z0-9_-]{1,32}$/.test(kid)) {
  console.error("Key id must be 1-32 characters: letters, digits, _ or -");
  process.exit(1);
}
console.log(`${kid}:${randomBytes(32).toString("base64")}`);
