import { randomUUID } from "node:crypto";
import { loadConfig } from "../src/server/config";
import { migrateDatabase, openDatabase } from "../src/server/db/client";
import { staffUsers } from "../src/server/db/schema";
import { consoleLogger } from "../src/server/logger";

// Adds a staff member (moderation console access): npm run staff:add -- someone@example.com [admin]
// They sign in at /staff/login with an email link.
async function main() {
  const email = process.argv[2]?.trim().toLowerCase();
  const role = process.argv[3] === "admin" ? "admin" : "moderator";
  if (!email || !email.includes("@")) {
    console.error("Usage: npm run staff:add -- <email> [admin]");
    process.exit(1);
  }
  const config = loadConfig();
  const handle = await openDatabase({
    databaseUrl: config.databaseUrl,
    pgliteDataDir: config.pgliteDataDir,
    sslCa: config.databaseSslCa,
    logger: consoleLogger,
  });
  try {
    if (handle.kind === "pglite") await migrateDatabase(handle);
    await handle.db
      .insert(staffUsers)
      .values({ id: randomUUID(), email, role, createdAt: new Date() })
      .onConflictDoUpdate({ target: staffUsers.email, set: { role, disabledAt: null } });
    console.log(`Staff member ${email} (${role}) is set up.`);
  } finally {
    await handle.close();
  }
}

main().catch((error) => {
  console.error("Failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
