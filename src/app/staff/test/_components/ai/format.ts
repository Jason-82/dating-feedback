import type { TestCost, TestUsage } from "@/lib/contracts";

/**
 * Number formatting for the AI testing tools. Client-safe. Dollars are always estimates from token
 * counts and list prices, so they're shown with "≈" and COST_HINT.
 */

const WHOLE = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const CENTS = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const SMALL = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const CLOCK = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });

export const COST_HINT = "Estimated from token counts and list prices; your Anthropic bill is the source of truth.";
export const TOKENS_HINT = "Tokens are the pieces of text the AI reads and writes; the provider charges per token.";

/**
 * "$0.0123" under a cent (four decimals), "$0.42" or "$0.123" under a dollar (three significant
 * digits), "$3.10" from a dollar; "under $0.0001" for an amount four decimals would round to
 * nothing, which would read as free.
 */
export function formatDollars(usd: number): string {
  if (usd === 0) return "$0";
  if (usd < 0.00005) return "under $0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${SMALL.format(Number(usd.toPrecision(3)))}`;
  return `$${CENTS.format(usd)}`;
}

/** An estimated amount: "≈ $0.014", or a dash when it isn't known. */
export function formatUsd(usd: number | null): string {
  return usd === null ? "–" : `≈ ${formatDollars(usd)}`;
}

export function formatCost(cost: TestCost): string {
  return formatUsd(cost.usd);
}

/** "3,412 in · 812 out · 1,100 written to cache", leaving out cache parts that are zero. */
export function formatTokens(usage: TestUsage | null): string {
  if (!usage) return "No token counts";
  const parts = [`${WHOLE.format(usage.inputTokens)} in`, `${WHOLE.format(usage.outputTokens)} out`];
  if (usage.cacheWriteTokens > 0) parts.push(`${WHOLE.format(usage.cacheWriteTokens)} written to cache`);
  if (usage.cacheReadTokens > 0) parts.push(`${WHOLE.format(usage.cacheReadTokens)} read from cache`);
  return parts.join(" · ");
}

/** "0.9 s", "6.2 s", "62 s". */
export function formatLatency(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  return seconds < 10 ? `${seconds.toFixed(1)} s` : `${Math.round(seconds)} s`;
}

/** "just now", "5 minutes ago", "3 hours ago", "2 days ago". */
export function formatAgo(iso: string, now: Date): string {
  const minutes = Math.floor((now.getTime() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${plural(minutes, "minute")} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${plural(hours, "hour")} ago`;
  return `${plural(Math.floor(hours / 24), "day")} ago`;
}

/** "83%" of a whole, or a dash when there's nothing to divide by. */
export function formatShare(part: number, whole: number): string {
  return whole === 0 ? "–" : `${Math.round((part / whole) * 100)}%`;
}

/** A 0-to-1 rate as a whole percentage ("88%"), or a dash. */
export function formatRate(rate: number | null): string {
  return rate === null ? "–" : `${Math.round(rate * 100)}%`;
}

/** A time of day in UTC: "16:00 UTC". */
export function formatClockTime(iso: string): string {
  return `${CLOCK.format(new Date(iso))} UTC`;
}

/** "1 case", "3 cases". */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${WHOLE.format(n)} ${n === 1 ? one : many}`;
}
