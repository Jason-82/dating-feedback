import { createHash, timingSafeEqual } from "node:crypto";
import { TEST_PASSCODE_GUESS_LIMITS } from "@/lib/domain";
import { DAY_MS, HOUR_MS } from "../clock";
import type { AppConfig, StagingConfig } from "../config";
import type { AppContext } from "../context";
import { AppError } from "../errors";
import { networkOf } from "../ip";
import type { RateLimitResult } from "../ratelimit";

/**
 * The test environment's (APP_ENV=staging) guard and passcode. Every other build leaves its page and
 * routes out (*.staging.tsx and *.staging.ts, see pageExtensions in next.config.ts), its routes are
 * wrapped with route(..., { stagingOnly: true }), and every service in src/server/staging checks
 * again, so a route that forgot the option still can't run any of it in production.
 */

/** Not found outside the test environment, as if the feature didn't exist. */
export function assertStaging(ctx: { config: Pick<AppConfig, "staging"> }): StagingConfig {
  if (!ctx.config.staging) throw new AppError("not_found", "Not found.");
  return ctx.config.staging;
}

/**
 * True only in the test environment, for STAGING_PASSCODE. Both sides are hashed first, so the
 * comparison takes the same time whatever was sent, its length included. Surrounding spaces are
 * ignored, as config ignores them in the variable. Nothing is counted: the reset asks for the
 * passcode from someone already signed in as staff. The sign-in pages use signInPasscodeMatches.
 */
export function passcodeMatches(config: Pick<AppConfig, "staging">, presented: unknown): boolean {
  if (!config.staging || typeof presented !== "string") return false;
  return timingSafeEqual(digest(presented.trim()), digest(config.staging.passcode));
}

type PasscodeCtx = Pick<AppContext, "config" | "crypto" | "rateLimiter" | "logger">;

/**
 * The sign-in pages' passcode check: true when `presented` is the passcode and guessing hasn't used
 * up either limit (TEST_PASSCODE_GUESS_LIMITS). The passcode signs in as anyone, admins included, so
 * a wrong one (any non-empty passcode that doesn't match) counts against its network's hourly limit
 * and the app-wide daily one. While either is full, every passcode is refused, the right one
 * included, so guessing can't go on.
 *
 * Each limit judges a passcode and counts a wrong one in one statement, under its bucket's row lock
 * (judgeGuess). So guesses sent all at once are judged one after another, each against the wrong
 * ones counted before it: however many arrive together, no more wrong guesses than the limit are
 * judged while it is open. A check that read the counts first and counted afterwards would judge a
 * whole burst against the counts as they were before it.
 *
 * The caller answers the same either way: telling the passcode's holder about a lockout would tell
 * a guesser that a guess was right. For the same reason every passcode runs the same statements: the
 * right one is judged without being counted.
 */
export async function signInPasscodeMatches(
  ctx: PasscodeCtx,
  input: { presented: unknown; ip: string; purpose: "requester" | "staff" },
): Promise<boolean> {
  const staging = ctx.config.staging;
  if (!staging || typeof input.presented !== "string" || input.presented.trim() === "") return false;
  const matches = passcodeMatches(ctx.config, input.presented);
  const judged = await judgeGuess(ctx, guessLimits(ctx, staging, input.ip), { wrong: !matches });
  const locked = judged.some(({ result }) => !result.allowed);
  if (matches && !locked) return true;
  logRefusal(ctx, judged, { purpose: input.purpose, locked });
  return false;
}

interface GuessLimit {
  scope: "network" | "app";
  key: string;
  limit: number;
  windowMs: number;
}

const GUESS_KEY_NAMESPACE = "staging-passcode";

/**
 * The two counts a wrong guess goes into. Both keys hold a keyed hash of the configured passcode, so
 * a new STAGING_PASSCODE starts them afresh: guesses at the old one say nothing about it. The
 * network's key covers the network too (callers without a usable IP share one bucket).
 */
function guessLimits(ctx: PasscodeCtx, staging: StagingConfig, ip: string): GuessLimit[] {
  // A keyed hash has a fixed length, so it can lead the network's input without a separator issue.
  const passcodeId = ctx.crypto.keyedHash(GUESS_KEY_NAMESPACE, staging.passcode);
  const network = networkOf(ip) ?? "no-network";
  const networkHash = ctx.crypto.keyedHash(`${GUESS_KEY_NAMESPACE}:network`, `${passcodeId}:${network}`);
  return [
    {
      scope: "network",
      key: `${GUESS_KEY_NAMESPACE}:network:${networkHash}`,
      limit: TEST_PASSCODE_GUESS_LIMITS.wrongPerNetworkPerHour,
      windowMs: HOUR_MS,
    },
    { scope: "app", key: `${GUESS_KEY_NAMESPACE}:app:${passcodeId}`, limit: TEST_PASSCODE_GUESS_LIMITS.wrongAppWidePerDay, windowMs: DAY_MS },
  ];
}

/** Each limit's verdict on this passcode: one atomic hit each, which counts it only when it is wrong. */
async function judgeGuess(ctx: PasscodeCtx, limits: GuessLimit[], guess: { wrong: boolean }) {
  const judged: { limit: GuessLimit; result: RateLimitResult }[] = [];
  for (const limit of limits) {
    judged.push({ limit, result: await ctx.rateLimiter.hit(limit.key, limit.limit, limit.windowMs, { counts: guess.wrong }) });
  }
  return judged;
}

/** Logs a refused passcode, with counts and scopes only: never the passcode, the address or the IP. */
function logRefusal(
  ctx: PasscodeCtx,
  judged: { limit: GuessLimit; result: RateLimitResult }[],
  fields: { purpose: "requester" | "staff"; locked: boolean },
): void {
  const remaining = Object.fromEntries(judged.map(({ limit, result }) => [`${limit.scope}_remaining`, result.remaining]));
  ctx.logger.warn("staging_passcode_rejected", { ...fields, ...remaining });
  // The wrong guess that takes a limit's last place fills it: once per window. A right passcode is
  // never counted, so it never fills one.
  for (const { limit, result } of judged) {
    if (result.allowed && result.remaining === 0) ctx.logger.warn("staging_passcode_locked", { scope: limit.scope, limit: limit.limit });
  }
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}
