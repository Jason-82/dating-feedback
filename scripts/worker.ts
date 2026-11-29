import { loadConfig } from "../src/server/config";
import { createAppContext } from "../src/server/context";
import { errorFields } from "../src/server/logger";
import { startJobLoop } from "../src/server/jobs/worker";

// The background worker (npm run worker): schedules periodic work and runs queued jobs until it gets
// SIGINT or SIGTERM. On the first signal it finishes the job in progress, closes the database and
// exits; a second signal exits at once.
//
// It needs DATABASE_URL (in production and the test environment, POSTGRES_URL also works). With the
// embedded database, jobs run inside the web server instead (RUN_JOBS_IN_PROCESS): a second process
// opening PGlite's data directory would corrupt it. Like the app, it refuses a database another
// environment has claimed (db/environment-marker.ts). On Vercel nothing runs it: Vercel Cron calls
// /api/cron/tick every minute (vercel.json).
async function main() {
  const config = loadConfig();
  if (!config.databaseUrl) {
    console.error(
      "The worker needs DATABASE_URL (or, in production and staging, POSTGRES_URL). With the embedded database, jobs run inside the web server (RUN_JOBS_IN_PROCESS).",
    );
    process.exit(1);
  }

  const ctx = await createAppContext(config);
  const stopLoop = startJobLoop(ctx);
  let stopping = false;

  const shutdown = (signal: NodeJS.Signals) => {
    if (stopping) {
      ctx.logger.warn("worker_forced_exit", { signal });
      process.exit(1);
    }
    stopping = true;
    ctx.logger.info("worker_stopping", { signal });
    stopLoop()
      .then(() => ctx.close())
      .then(() => {
        ctx.logger.info("worker_stopped", {});
        process.exit(0);
      })
      .catch((error: unknown) => {
        ctx.logger.error("worker_stop_failed", errorFields(error));
        process.exit(1);
      });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  ctx.logger.info("worker_started", { db: ctx.dbKind });
}

main().catch((error) => {
  // Startup only (config, database connection): no request data exists yet.
  console.error("Worker failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
