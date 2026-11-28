import { json, route } from "@/server/http";

/** GET /api/health: liveness check. Public, and says nothing about the database or configuration. */
export const GET = route("health", async () => json({ ok: true }));
