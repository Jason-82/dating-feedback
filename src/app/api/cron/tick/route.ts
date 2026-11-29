import { constantTimeEqual } from "@/server/crypto/tokens";
import { AppError } from "@/server/errors";
import { json, route } from "@/server/http";
import { runCronTick } from "@/server/jobs/runner";
import type { AppContext } from "@/server/context";

/**
 * Seconds the host lets one tick run: the most Vercel Pro allows, so a slow model reply in an
 * extraction can finish inside its tick. The tick keeps its own work within CRON_TICK_LIMITS, under this.
 */
export const maxDuration = 300;

/**
 * Runs due background work for hosts without a long-running worker (spec: Endpoints, POST /api/cron/tick).
 * Call it every minute with `Authorization: Bearer $CRON_SECRET`. GET is accepted too, because some
 * schedulers send GET: Vercel Cron (vercel.json) calls it with GET and that header. Disabled (404)
 * when CRON_SECRET isn't set. The response holds only counts.
 */
async function tick(request: Request, ctx: AppContext): Promise<Response> {
  const secret = ctx.config.cronSecret;
  if (!secret) throw new AppError("not_found", "Not found.");
  const header = request.headers.get("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  if (!presented || !constantTimeEqual(presented, secret)) throw new AppError("unauthorized", "Not allowed.");
  const result = await runCronTick(ctx);
  return json({ ok: true, ...result });
}

// Server-to-server: authenticated by the bearer secret, so the browser Origin check doesn't apply.
export const POST = route("cron.tick", tick, { skipOriginCheck: true });
export const GET = route("cron.tick", tick, { skipOriginCheck: true });
