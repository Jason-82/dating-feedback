import { createHash, timingSafeEqual } from "node:crypto";
import type { AppConfig, StagingConfig } from "../config";
import { AppError } from "../errors";

/**
 * The test environment's (APP_ENV=staging) guard and passcode. Its routes are wrapped with
 * route(..., { stagingOnly: true }), and every service in src/server/staging checks again, so a
 * route that forgot the option still can't run any of it in production.
 */

/** Not found outside the test environment, as if the feature didn't exist. */
export function assertStaging(ctx: { config: Pick<AppConfig, "staging"> }): StagingConfig {
  if (!ctx.config.staging) throw new AppError("not_found", "Not found.");
  return ctx.config.staging;
}

/**
 * True only in the test environment, for STAGING_PASSCODE. Both sides are hashed first, so the
 * comparison takes the same time whatever was sent, its length included. Surrounding spaces are
 * ignored, as config ignores them in the variable.
 */
export function passcodeMatches(config: Pick<AppConfig, "staging">, presented: unknown): boolean {
  if (!config.staging || typeof presented !== "string") return false;
  return timingSafeEqual(digest(presented.trim()), digest(config.staging.passcode));
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}
