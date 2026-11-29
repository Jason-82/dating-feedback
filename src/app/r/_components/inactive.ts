import type { InactiveLinkState } from "@/lib/contracts";

/**
 * Which page a call refused with "gone" leads to. The refusal says, by the server's clock: a
 * device's own clock can be wrong, and the test environment's runs ahead of real time. The device's
 * clock decides only when a refusal doesn't say.
 */
export function inactiveScreenFor(details: Record<string, unknown>, expiresAt: string, now: number): InactiveLinkState {
  const state = details.state;
  if (state === "expired" || state === "closed") return state;
  return now >= Date.parse(expiresAt) ? "expired" : "closed";
}
