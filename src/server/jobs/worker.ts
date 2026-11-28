import { loadConfig, type AppConfig } from "../config";
import { getAppContext, type AppContext } from "../context";
import { errorFields } from "../logger";
import { purgeShortLivedRows } from "../retention/maintenance";
import { runDueJobs, type RunDueJobsOptions } from "./runner";
import { scheduleDueWork } from "./scheduler";

/**
 * The job loop: every few seconds, schedule due periodic work, run due jobs and delete expired
 * short-lived rows. It runs in the worker process (scripts/worker.ts) or, in development with the
 * embedded database, inside the Next.js server (src/instrumentation.ts), where it is started at most
 * once per process. Never on Vercel, whose instances don't live between requests: there the cron
 * endpoint runs the same work every minute (runCronTick).
 */

export const DEFAULT_LOOP_INTERVAL_MS = 5000;
/** Jobs per tick. A full batch means more may be waiting, so the next tick starts right away. */
const BATCH_LIMIT = 20;
/** The phase `next build` runs in. Nothing may run jobs while the app is being built. */
const BUILD_PHASE = "phase-production-build";

/** Stops the loop: starts no new tick, lets the job in progress finish, and resolves when the loop is idle. */
export type StopJobLoop = () => Promise<void>;

export interface JobLoopOptions {
  intervalMs?: number;
  /** For tests; the production registry otherwise. */
  handlers?: RunDueJobsOptions["handlers"];
}

/**
 * Starts the loop and returns its stop function; the first tick runs at once. Ticks never overlap:
 * the next one is scheduled only when the current one has finished, `intervalMs` later (or at once
 * after a full batch). A tick that fails (the database is unreachable, say) is logged and the loop
 * carries on.
 */
export function startJobLoop(ctx: AppContext, options: JobLoopOptions = {}): StopJobLoop {
  const intervalMs = options.intervalMs ?? DEFAULT_LOOP_INTERVAL_MS;
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;

  /** Resolves true when the batch was full. Never rejects. */
  async function tick(): Promise<boolean> {
    try {
      // The context lives as long as the loop, so the test environment's clock catches up here.
      await ctx.clock.refresh?.();
      await scheduleDueWork(ctx);
      const result = await runDueJobs(ctx, { limit: BATCH_LIMIT, handlers: options.handlers, shouldContinue: () => !stopping });
      // Logs and swallows its own failures, so it never makes the tick fail.
      await purgeShortLivedRows(ctx);
      return result.claimed >= BATCH_LIMIT;
    } catch (error) {
      ctx.logger.error("job_loop_tick_failed", errorFields(error));
      return false;
    }
  }

  function scheduleTick(delayMs: number): void {
    if (stopping) return;
    timer = setTimeout(() => {
      timer = null;
      inFlight = tick().then((batchWasFull) => {
        inFlight = null;
        scheduleTick(batchWasFull ? 0 : intervalMs);
      });
    }, delayMs);
  }

  scheduleTick(0);
  ctx.logger.info("job_loop_started", { interval_ms: intervalMs });
  return async function stop() {
    stopping = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    await inFlight;
  };
}

// ---------------------------------------------------------------------------
// Inside the Next.js server
// ---------------------------------------------------------------------------

/**
 * The once-per-process guard lives on globalThis under a registered symbol, so it holds however many
 * times the module is loaded (Next.js can evaluate instrumentation again in development).
 */
const LOOP_KEY = Symbol.for("dating-feedback.in-process-job-loop");
type LoopHolder = { [LOOP_KEY]?: Promise<StopJobLoop> };

export interface InProcessLoopOptions {
  /** The process environment, passed in by the caller (services never read process.env). */
  env: Record<string, string | undefined>;
  // Seams for tests; the real implementations otherwise.
  loadConfig?: (env: Record<string, string | undefined>) => Pick<AppConfig, "runJobsInProcess">;
  getContext?: () => Promise<AppContext>;
  startLoop?: (ctx: AppContext) => StopJobLoop;
  holder?: object;
}

/**
 * Starts the job loop inside this server process when the config says jobs run in-process (the
 * default with the embedded database, which a separate worker can't share; never with a database
 * URL unless RUN_JOBS_IN_PROCESS says so, and never on Vercel) and this isn't a build.
 * The loop uses the process-wide context, so it shares the server's one database handle (two PGlite
 * instances on one data directory would corrupt it). Returns the running loop's stop function, or null
 * if jobs don't run here. A failed start (the database didn't open) is not remembered, so a later
 * call can retry.
 */
export async function startInProcessJobLoop(options: InProcessLoopOptions): Promise<StopJobLoop | null> {
  if (options.env.NEXT_PHASE === BUILD_PHASE) return null;
  const readConfig = options.loadConfig ?? loadConfig;
  if (!readConfig(options.env).runJobsInProcess) return null;

  const holder = (options.holder ?? globalThis) as LoopHolder;
  const running = holder[LOOP_KEY];
  if (running) return running;

  const getContext = options.getContext ?? getAppContext;
  const startLoop = options.startLoop ?? ((ctx: AppContext) => startJobLoop(ctx));
  const starting = getContext().then(startLoop);
  holder[LOOP_KEY] = starting;
  starting.catch(() => {
    if (holder[LOOP_KEY] === starting) delete holder[LOOP_KEY];
  });
  return starting;
}
