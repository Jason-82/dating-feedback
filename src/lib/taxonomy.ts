/**
 * Taxonomy v1 (spec: Themes, pooling and reports > Taxonomy v1), transcribed verbatim.
 *
 * Each code has fixed display lines. Reports are written only from these lines, so no responder
 * text ever reaches the requester. A null line means that side isn't used for the code.
 *
 * `quickNegative` / `quickPositive` are the labels the responder sees in the quick option when the
 * report line is written from the requester's point of view ("them" = the responder). They mean
 * exactly the same thing as the report line; only the perspective changes.
 *
 * Shared by server and client code: keep this file free of server-only imports.
 */
export const TAXONOMY_VERSION = 1;

export const TAXONOMY_GROUPS = [
  "positive",
  "conversation",
  "energy",
  "presentation",
  "planning",
  "pace",
  "followup",
  "interest",
  "fit",
  "other",
] as const;
export type TaxonomyGroup = (typeof TAXONOMY_GROUPS)[number];

export interface TaxonomyEntry {
  code: string;
  group: TaxonomyGroup;
  negativeLine: string | null;
  positiveLine: string | null;
  quickNegative?: string;
  quickPositive?: string;
}

export const TAXONOMY_V1: readonly TaxonomyEntry[] = [
  { code: "positive.easy_to_talk_to", group: "positive", negativeLine: null, positiveLine: "Easy to talk to" },
  { code: "positive.fun", group: "positive", negativeLine: null, positiveLine: "Fun to be with" },
  { code: "positive.respectful", group: "positive", negativeLine: null, positiveLine: "Respectful" },
  { code: "conversation.talked_a_lot", group: "conversation", negativeLine: "Talked more than they listened", positiveLine: null },
  { code: "conversation.quiet", group: "conversation", negativeLine: "Hard to get talking", positiveLine: null },
  {
    code: "conversation.few_questions",
    group: "conversation",
    negativeLine: "Asked few questions about them",
    positiveLine: null,
    quickNegative: "Asked few questions about me",
  },
  { code: "conversation.interview_style", group: "conversation", negativeLine: "Questions felt like an interview", positiveLine: null },
  { code: "conversation.listening", group: "conversation", negativeLine: "Didn't seem to listen", positiveLine: "Good listener" },
  { code: "conversation.humor", group: "conversation", negativeLine: "Humor didn't land", positiveLine: "Funny" },
  { code: "conversation.work_talk", group: "conversation", negativeLine: "Talked about work a lot", positiveLine: null },
  { code: "conversation.negativity", group: "conversation", negativeLine: "Came across as negative", positiveLine: "Upbeat" },
  { code: "conversation.too_heavy", group: "conversation", negativeLine: "Got too serious too soon", positiveLine: null },
  {
    code: "conversation.too_shallow",
    group: "conversation",
    negativeLine: "Conversation stayed on the surface",
    positiveLine: "Good depth of conversation",
  },
  { code: "conversation.phone", group: "conversation", negativeLine: "On the phone during the date", positiveLine: null },
  { code: "energy.level", group: "energy", negativeLine: "Low energy", positiveLine: "Good energy" },
  { code: "energy.nerves", group: "energy", negativeLine: "Seemed nervous", positiveLine: "Relaxed" },
  { code: "energy.confidence", group: "energy", negativeLine: "Seemed unsure of themselves", positiveLine: "Confident" },
  { code: "energy.arrogance", group: "energy", negativeLine: "Came across as arrogant", positiveLine: null },
  { code: "energy.warmth", group: "energy", negativeLine: "Came across as cold", positiveLine: "Warm" },
  {
    code: "presentation.style",
    group: "presentation",
    negativeLine: "Style didn't work for them",
    positiveLine: "Dressed well",
    quickNegative: "Style didn't work for me",
  },
  { code: "presentation.grooming", group: "presentation", negativeLine: "Grooming", positiveLine: "Well put together" },
  {
    code: "presentation.body_language",
    group: "presentation",
    negativeLine: "Closed-off body language",
    positiveLine: "Open body language",
  },
  { code: "presentation.photos", group: "presentation", negativeLine: "Looked different from photos", positiveLine: null },
  { code: "planning.venue", group: "planning", negativeLine: "Place didn't suit the date", positiveLine: "Good choice of place" },
  { code: "planning.late", group: "planning", negativeLine: "Arrived late", positiveLine: null },
  {
    code: "planning.initiative",
    group: "planning",
    negativeLine: "Left the planning to them",
    positiveLine: "Planned the date well",
    quickNegative: "Left the planning to me",
  },
  { code: "planning.bill", group: "planning", negativeLine: "Awkward about the bill", positiveLine: null },
  { code: "pace.too_fast", group: "pace", negativeLine: "Moved too fast physically", positiveLine: null },
  { code: "pace.too_slow", group: "pace", negativeLine: "Didn't show romantic interest", positiveLine: null },
  { code: "pace.mixed_signals", group: "pace", negativeLine: "Sent mixed signals", positiveLine: null },
  { code: "followup.too_much", group: "followup", negativeLine: "Texted too much afterward", positiveLine: null },
  { code: "followup.slow", group: "followup", negativeLine: "Slow to follow up", positiveLine: null },
  { code: "followup.none", group: "followup", negativeLine: "Didn't follow up", positiveLine: null },
  { code: "followup.tone", group: "followup", negativeLine: "Follow-up messages felt off", positiveLine: "Good follow-up" },
  {
    code: "interest.seemed_uninterested",
    group: "interest",
    negativeLine: "Seemed uninterested in them",
    positiveLine: null,
    quickNegative: "Seemed uninterested in me",
  },
  { code: "interest.too_intense", group: "interest", negativeLine: "Came on too strong", positiveLine: null },
  { code: "fit.life_stage", group: "fit", negativeLine: "Different life stage or goals", positiveLine: null },
  { code: "fit.age", group: "fit", negativeLine: "Age difference", positiveLine: null },
  { code: "fit.values", group: "fit", negativeLine: "Different values", positiveLine: null },
  { code: "fit.interests", group: "fit", negativeLine: "Few shared interests", positiveLine: "Lots in common" },
  { code: "fit.lifestyle", group: "fit", negativeLine: "Different lifestyle", positiveLine: null },
  { code: "fit.distance", group: "fit", negativeLine: "Lives too far away", positiveLine: null },
  { code: "fit.physical_attraction", group: "fit", negativeLine: "Not physically attracted", positiveLine: null },
  {
    code: "other.no_spark",
    group: "other",
    negativeLine: "No spark, no specific reason",
    positiveLine: null,
    quickNegative: "No spark, nothing specific",
  },
  {
    code: "other.external",
    group: "other",
    negativeLine: "Their own situation (timing, not ready, someone else)",
    positiveLine: null,
    quickNegative: "My own situation (timing, not ready, someone else)",
  },
];

const BY_CODE = new Map(TAXONOMY_V1.map((entry) => [entry.code, entry]));

export function getTaxonomyEntry(code: string): TaxonomyEntry | undefined {
  return BY_CODE.get(code);
}

export function isTaxonomyCode(code: string): boolean {
  return BY_CODE.has(code);
}

/** The fixed report line for a code and polarity, or null when that side isn't used (or the code is unknown). */
export function displayLine(code: string, polarity: "positive" | "negative"): string | null {
  const entry = BY_CODE.get(code);
  if (!entry) return null;
  return polarity === "positive" ? entry.positiveLine : entry.negativeLine;
}

/**
 * Kind for an item that has no model-assigned kind (quick-option taps; spec: Quick-option items):
 * fit codes are fit, other.no_spark is no_spark, other.external is external, everything else fixable.
 */
export function kindForCode(code: string): "fixable" | "fit" | "no_spark" | "external" {
  if (code === "other.no_spark") return "no_spark";
  if (code === "other.external") return "external";
  if (code.startsWith("fit.")) return "fit";
  return "fixable";
}

/** `other.<3 to 6 word label>` codes produced by extraction when nothing in the taxonomy fits. Never shown in reports. */
export const OTHER_LABEL_PATTERN = /^other\.[a-z0-9]+(?:_[a-z0-9]+){2,5}$/;
