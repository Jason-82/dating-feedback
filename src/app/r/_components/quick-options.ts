import { QUICK_GROUP_LABELS, QUICK_SAFETY_NUDGE_CODES } from "@/lib/copy";
import { QUICK_MAX_NEGATIVE, QUICK_MAX_POSITIVE, type ResponderContext } from "@/lib/domain";
import { TAXONOMY_V1 } from "@/lib/taxonomy";

/**
 * What the quick option offers (spec: Responder: quick option), derived from taxonomy v1 so the
 * screens and the server's validation (src/server/responder/quick.ts) can't drift apart.
 */

export interface QuickOption {
  code: string;
  /** The responder-facing wording: the quick label where the report line says "them". */
  label: string;
}

export type QuickGroupKey = keyof typeof QUICK_GROUP_LABELS;

export interface QuickGroup {
  key: QuickGroupKey;
  label: string;
  options: QuickOption[];
}

export const MAX_WORKED = QUICK_MAX_POSITIVE;
export const MAX_DIDNT_WORK = QUICK_MAX_NEGATIVE;

/** The two "didn't work" tiles that are picks themselves rather than groups. */
export const DIRECT_PICK_CODES = ["other.no_spark", "other.external"] as const;
const OWN_SITUATION = "other.external";
/** On a single date the requester always asked, so they followed up. */
const ENDING_ONLY_CODES: ReadonlySet<string> = new Set(["followup.none"]);
const NUDGE_CODES: ReadonlySet<string> = new Set(QUICK_SAFETY_NUDGE_CODES);
const GROUP_ORDER = Object.keys(QUICK_GROUP_LABELS) as QuickGroupKey[];

/** Step 1, "What worked?": every positive display line. */
export function workedOptions(): QuickOption[] {
  return TAXONOMY_V1.flatMap((entry) =>
    entry.positiveLine === null ? [] : [{ code: entry.code, label: entry.quickPositive ?? entry.positiveLine }],
  );
}

/** Step 2's 8 groups, in the spec's order, each with its negative lines for this link. */
export function didntWorkGroups(context: ResponderContext): QuickGroup[] {
  return GROUP_ORDER.map((key) => ({
    key,
    label: QUICK_GROUP_LABELS[key],
    options: TAXONOMY_V1.flatMap((entry) => {
      if (entry.group !== key || entry.negativeLine === null) return [];
      if (context !== "ended_after_dates" && ENDING_ONLY_CODES.has(entry.code)) return [];
      return [{ code: entry.code, label: entry.quickNegative ?? entry.negativeLine }];
    }),
  }));
}

/** Step 2's two direct picks: "No spark, nothing specific" and "My own situation (...)". */
export function directPicks(): QuickOption[] {
  return DIRECT_PICK_CODES.map((code) => {
    const entry = TAXONOMY_V1.find((candidate) => candidate.code === code);
    const label = entry?.quickNegative ?? entry?.negativeLine;
    if (!label) throw new Error(`taxonomy has no quick label for ${code}`);
    return { code, label };
  });
}

/**
 * Step 3, "When did it stop feeling like a match?", isn't asked for a link made for an ending, or
 * when "My own situation" was the only "didn't work" pick, or there was none.
 */
export function asksWhen(context: ResponderContext, didntWork: readonly string[]): boolean {
  if (context === "ended_after_dates") return false;
  if (didntWork.length === 0) return false;
  return !(didntWork.length === 1 && didntWork[0] === OWN_SITUATION);
}

/** Pace and pressure taps offer a private safety report (the tap itself stays ordinary feedback). */
export function showsSafetyNudge(didntWork: readonly string[]): boolean {
  return didntWork.some((code) => NUDGE_CODES.has(code));
}

/** Adds or removes a pick, never past the limit. */
export function togglePick(picks: readonly string[], code: string, max: number): string[] {
  if (picks.includes(code)) return picks.filter((pick) => pick !== code);
  return picks.length >= max ? [...picks] : [...picks, code];
}

/**
 * The quick option's steps, as far as the picks so far tell: "when" is left out entirely for an
 * ending, and from step 2 on it counts only once a "didn't work" pick asks for it (asksWhen), so the
 * header never says "2 of 3" above a Send button that ends the flow.
 */
export function stepCount(context: ResponderContext, onFirstStep = true, didntWork: readonly string[] = []): number {
  if (context === "ended_after_dates") return 2;
  return onFirstStep || asksWhen(context, didntWork) ? 3 : 2;
}
