import { json, route } from "@/server/http";

// A GET-only handler would otherwise be run once at build time and served as a static file.
export const dynamic = "force-dynamic";

/** GET /api/health: liveness check. Public, and says nothing about the database or configuration. */
export const GET = route("health", async () => json({ ok: true }));
