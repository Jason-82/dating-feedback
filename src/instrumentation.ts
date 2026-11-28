/**
 * Next.js calls `register` once when a server instance starts, before it serves requests.
 *
 * With the embedded database (development), background jobs (extraction, reminders, transcript
 * deletion, monthly reports) run inside the web server, because a separate worker can't share
 * PGlite's data directory. In production they run in `npm run worker` (RUN_JOBS_IN_PROCESS=false),
 * and this does nothing.
 *
 * Only the Node.js runtime may start it: the loop needs database drivers and long-lived timers. The
 * import sits inside the runtime check, as the Next.js docs show, so the Edge bundle never includes
 * the server modules. The rest of the guard (not during `next build`, enabled in config, at most
 * once per process) is in startInProcessJobLoop.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startInProcessJobLoop } = await import("./server/jobs/worker");
    await startInProcessJobLoop({ env: process.env });
  }
}
