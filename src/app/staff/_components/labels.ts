import type { z } from "zod";
import type { ResolveSafetyBody, SafetyQueueResponse } from "@/lib/contracts";
import type { ModerationAction, SafetyCategory, UserStatus } from "@/lib/domain";

/**
 * Plain-language labels for the staff console. Safe for server and client components (no server
 * imports, no runtime zod).
 */

export type FlagReason = z.infer<typeof SafetyQueueResponse>["flags"][number]["reason"];
export type Resolution = z.infer<typeof ResolveSafetyBody>["resolution"];

/** Why an automatic rule put the account in review (spec: Edge cases > Review rule; Safety handling). */
export const FLAG_REASON_TEXT: Record<FlagReason, string> = {
  stops: "Several people asked not to be contacted, or said the link reached the wrong person",
  safety_report: "A safety report came in through one of their links",
  minor_signal: "Someone on one of their links said they're under 18",
  pace_pattern: "Several people said they moved too fast physically",
  fast_answers: "Several of their links were answered within minutes of being made (legacy rule)",
};

/** Staff wording: the responder-facing SAFETY_CATEGORY_LABELS speak in the first person. */
const CATEGORY_TEXT: Record<SafetyCategory | "unspecified", string> = {
  pressure_or_coercion: "Pressure or coercion",
  threats: "Threats",
  physical_harm: "Physical harm",
  stalking_or_unwanted_contact: "Stalking or unwanted contact",
  felt_unsafe: "Felt unsafe",
  other: "Something else",
  unspecified: "Not specified",
};

const SOURCE_TEXT: Record<string, string> = {
  form: "Safety form (sent by the responder)",
  interviewer_flag: "Flagged by the interviewer",
  keyword_screen: "Flagged by the keyword screen",
  extraction_flag: "Flagged during theme coding",
};

export function categoryLabel(category: string): string {
  return (CATEGORY_TEXT as Record<string, string>)[category] ?? category;
}

export function sourceLabel(source: string): string {
  return SOURCE_TEXT[source] ?? source;
}

export const RESOLUTION_TEXT: Record<Resolution, string> = {
  no_action: "No action needed",
  warned: "Warned the account",
  suspended: "Suspended the account",
  banned: "Banned the account",
  other: "Other",
};

/** A stored resolution reads "<code>" or "<code>: <staff note>" (see resolveSafetyReport). */
export function describeResolution(resolution: string): { label: string; note: string | null } {
  const colon = resolution.indexOf(":");
  const code = colon === -1 ? resolution : resolution.slice(0, colon);
  const note = colon === -1 ? null : resolution.slice(colon + 1).trim() || null;
  return { label: (RESOLUTION_TEXT as Record<string, string>)[code] ?? code, note };
}

export const STATUS_TEXT: Record<UserStatus, string> = {
  active: "Active",
  suspended: "Suspended",
  banned: "Banned",
};

export const ACTION_TEXT: Record<ModerationAction, { verb: string; done: string; explain: string }> = {
  warn: {
    verb: "Warn",
    done: "Warning recorded.",
    explain: "Emails a warning on the next 1st, so its timing doesn't point at a report. The account keeps working.",
  },
  suspend: {
    verb: "Suspend",
    done: "Account suspended.",
    explain:
      "Takes effect now: the account can't make links and its live links close. The email says only that it follows a review of reports about the account.",
  },
  unsuspend: {
    verb: "Lift the suspension",
    done: "Suspension lifted.",
    explain: "The account works again. Links closed by the suspension stay closed.",
  },
  ban: {
    verb: "Ban",
    done: "Account banned.",
    explain: "Closes the account for good: its live links close and it's signed out everywhere.",
  },
};
