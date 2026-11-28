import { lt, sql } from "drizzle-orm";
import { HOUR_MS, type Clock } from "../clock";
import type { Db } from "../db/client";
import { llmCallCounters } from "../db/schema";
import { errorFields, type Logger } from "../logger";
import type { LlmClient, LlmJsonResult } from "./types";

/**
 * A ceiling on model calls app-wide per clock hour (UTC), wrapped around ctx.llm in context.ts.
 * Responder budgets are per link and network, so someone with many IP addresses could otherwise
 * multiply interview model calls on one link without limit. Every call first takes one unit of the
 * hour's count in llm_call_counters; once the count is at config.llm.maxCallsPerHour, the call
 * returns `over_budget` without reaching the provider. The interview then asks the script's fixed
 * question, as for any failed call, and extraction waits for the next hour without using up an attempt.
 *
 * - The ceiling is global, never per link or requester, so whether a call gets through reflects all
 *   traffic, not anything about one link. Only an hour and a count are stored.
 * - Taking a unit is one atomic upsert that stops at the ceiling, so concurrent calls on every app
 *   instance never take more than the ceiling between them, and exactly one call each hour (the one
 *   that takes the last unit) logs the warning.
 * - "Now" is ctx.clock, so tests (and a test environment's clock) decide the hour.
 * - Model calls happen outside transactions (the interview service and extraction see to that),
 *   which this relies on: it counts through the app's own connection.
 */
export interface CallCeilingDeps {
  db: Db;
  clock: Clock;
  logger: Logger;
  maxCallsPerHour: number;
}

export function withHourlyCallCeiling(llm: LlmClient, deps: CallCeilingDeps): LlmClient {
  return {
    async completeJson(request) {
      let taken: boolean;
      try {
        taken = await takeCall(deps);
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

/** Takes one of this hour's calls, or returns false when they are all taken. */
async function takeCall(deps: CallCeilingDeps): Promise<boolean> {
  const max = deps.maxCallsPerHour;
  const [row] = await deps.db
    .insert(llmCallCounters)
    .values({ hour: callHourOf(deps.clock.now()), calls: 1 })
    .onConflictDoUpdate({
      target: llmCallCounters.hour,
      set: { calls: sql`${llmCallCounters.calls} + 1` },
      setWhere: sql`${llmCallCounters.calls} < ${max}`,
    })
    .returning({ calls: llmCallCounters.calls });
  if (!row) return false;
  if (row.calls === max) deps.logger.warn("llm_call_ceiling_reached", { calls: row.calls, max_calls_per_hour: max });
  return true;
}

function overBudget(): LlmJsonResult {
  return { ok: false, reason: "over_budget", latencyMs: 0 };
}
