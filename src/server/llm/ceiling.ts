import { lt, sql } from "drizzle-orm";
import { INTERVIEW_CALL_SHARE_PERCENT, TEST_TOOLS } from "@/lib/domain";
import { HOUR_MS, type Clock } from "../clock";
import type { Db } from "../db/client";
import { llmCallCounters } from "../db/schema";
import { errorFields, type Logger } from "../logger";
import { LLM_PURPOSES, type LlmClient, type LlmJsonResult, type LlmPurpose } from "./types";

/**
 * A ceiling on model calls app-wide per clock hour (UTC), wrapped around ctx.llm in context.ts.
 * Responder budgets are per link and network, so someone with many IP addresses could otherwise
 * multiply interview model calls on one link without limit. Every call first takes one unit of the
 * hour's count in llm_call_counters, but only while the count is under its purpose's limit
 * (callLimitFor): interview turns stop at INTERVIEW_CALL_SHARE_PERCENT of
 * config.llm.maxCallsPerHour, extraction may use all of it. A call over its limit returns
 * `over_budget` without reaching the provider. The interview then asks the script's fixed question,
 * as for any failed call, and extraction waits for the next hour without using up an attempt.
 *
 * - One count for every purpose, so the ceiling caps all calls together. Interview turns, which
 *   anyone holding a link can drive, never reach the hour's last units, so extraction always finds
 *   calls left within the hour, however busy the interviews, and its transcripts get coded in time.
 *   That needs a ceiling of 2 or more (MIN_LLM_CALLS_PER_HOUR, which config enforces): interview
 *   turns always get at least one call, so a ceiling of 1 would be theirs whole.
 * - The ceiling is global, never per link or requester, so whether a call gets through reflects all
 *   traffic, not anything about one link. Only an hour and a count are stored.
 * - The test environment's AI testing tools (re-runs, test-case runs, model checks) may take
 *   TEST_TOOLS.callSharePercent of the hour there, from the same count. Everywhere else their
 *   purposes get no calls at all: such a call is refused before anything is counted or sent.
 * - Taking a unit is one atomic upsert that stops at the call's limit, so concurrent calls on every
 *   app instance never take more than it between them. Exactly one call each hour takes the unit that
 *   reaches each limit, whatever its own purpose, and logs the warning naming the purpose it stops.
 * - "Now" is ctx.clock, so tests (and a test environment's clock) decide the hour.
 * - Model calls happen outside transactions (the interview service and extraction see to that),
 *   which this relies on: it counts through the app's own connection.
 */
export interface CallCeilingDeps {
  db: Db;
  clock: Clock;
  logger: Logger;
  maxCallsPerHour: number;
  /** Only in the test environment: its AI testing tools may use their share of the hour. Off unless set. */
  testToolsAllowed?: boolean;
}

export function withHourlyCallCeiling(llm: LlmClient, deps: CallCeilingDeps): LlmClient {
  return {
    async completeJson(request) {
      let taken: boolean;
      try {
        taken = await takeCall(deps, request.purpose);
      } catch (error) {
        // The client contract is that completeJson never throws. Without a count the call isn't made.
        deps.logger.warn("llm_call_count_failed", errorFields(error));
        return { ok: false, reason: "provider_error", latencyMs: 0, detail: "call_count_failed" };
      }
      if (!taken) return overBudget();
      return llm.completeJson(request);
    },
  };
}

/** The start of the clock hour (UTC) `now` falls in: the counter's key. */
export function callHourOf(now: Date): Date {
  return new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
}

/** When the next hour's calls open up: the start of the next clock hour. */
export function nextCallHour(now: Date): Date {
  return new Date(callHourOf(now).getTime() + HOUR_MS);
}

/** Deletes the counters of hours that started before `before`. Returns how many. */
export async function purgeCallCountersBefore(ctx: { db: Db }, before: Date): Promise<number> {
  const deleted = await ctx.db.delete(llmCallCounters).where(lt(llmCallCounters.hour, before)).returning({ hour: llmCallCounters.hour });
  return deleted.length;
}

/**
 * How far a call of `purpose` may take the hour's count: interview turns their share of the ceiling
 * (rounded down, at least one call), extraction the whole ceiling, and the AI testing tools their
 * share where they are allowed (the test environment), else 0.
 */
export function callLimitFor(purpose: LlmPurpose, maxCallsPerHour: number, options: { testToolsAllowed?: boolean } = {}): number {
  switch (purpose) {
    case "interview_turn":
      return Math.max(1, Math.floor((maxCallsPerHour * INTERVIEW_CALL_SHARE_PERCENT) / 100));
    case "extraction":
      return maxCallsPerHour;
    case "extraction_experiment":
    case "model_check":
      return options.testToolsAllowed ? Math.max(1, Math.floor((maxCallsPerHour * TEST_TOOLS.callSharePercent) / 100)) : 0;
  }
}

/** Takes one of this hour's calls for `purpose`, or returns false when its limit is reached. */
async function takeCall(deps: CallCeilingDeps, purpose: LlmPurpose): Promise<boolean> {
  const limit = callLimitFor(purpose, deps.maxCallsPerHour, deps);
  // Before the upsert: its insert opens a new hour's row at one call without looking at the limit.
  if (limit === 0) return false;
  const [row] = await deps.db
    .insert(llmCallCounters)
    .values({ hour: callHourOf(deps.clock.now()), calls: 1 })
    .onConflictDoUpdate({
      target: llmCallCounters.hour,
      set: { calls: sql`${llmCallCounters.calls} + 1` },
      setWhere: sql`${llmCallCounters.calls} < ${limit}`,
    })
    .returning({ calls: llmCallCounters.calls });
  if (!row) return false;
  warnAtReachedLimits(deps, row.calls);
  return true;
}

/** The count only ever goes up by one, so each limit is reached once an hour: one warning each. A purpose with no calls has none. */
function warnAtReachedLimits(deps: CallCeilingDeps, calls: number): void {
  const max = deps.maxCallsPerHour;
  for (const purpose of LLM_PURPOSES) {
    const limit = callLimitFor(purpose, max, deps);
    if (limit > 0 && calls === limit) deps.logger.warn("llm_call_ceiling_reached", { purpose, calls, max_calls_per_hour: max });
  }
}

function overBudget(): LlmJsonResult {
  return { ok: false, reason: "over_budget", latencyMs: 0 };
}
