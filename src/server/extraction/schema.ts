import { z } from "zod";
import {
  KINDS,
  POLARITIES,
  STAGES,
  type ItemDropReason,
  type Kind,
  type Polarity,
  type ResponderContext,
  type Stage,
} from "@/lib/domain";
import { displayLine, isTaxonomyCode, OTHER_LABEL_PATTERN } from "@/lib/taxonomy";
import type { DroppedItem, ExplainedItems } from "../test-recorder";
import { requesterNameWords, scrubParaphrase } from "./scrub";

/**
 * The shape of an extraction reply, and the rules that turn it into theme items
 * (spec: Themes, pooling and reports > Extraction, field table).
 *
 * Two layers, so one bad item never costs the rest of a good reply:
 * 1. Shape (zod): the reply is an object with a boolean safety_flag and an array of items whose
 *    fields have the right types. A reply that fails is invalid as a whole; the caller retries once.
 * 2. Values (explainExtractionItems, and cleanExtractionItems over it): each item's code, polarity,
 *    kind, stage, specificity and confidence must be allowed values. An item that fails is dropped on
 *    its own, and the first rule it failed is its reason (the test environment shows them).
 *
 * The model also gets EXTRACTION_JSON_SCHEMA as a structured-output format, so in practice the shape
 * holds and enums come back valid; everything is still checked here, on our side.
 */

export const EXTRACTION_MAX_ITEMS = 20;
/** Spec: "confidence: 0 to 1; items under 0.5 are dropped". */
export const EXTRACTION_MIN_CONFIDENCE = 0.5;
export const SPECIFICITY_LEVELS = [0, 1, 2] as const;
export type Specificity = (typeof SPECIFICITY_LEVELS)[number];

/** `other.` plus six long words fits easily; anything longer is not a label. */
const MAX_CODE_LENGTH = 80;
const OTHER_PREFIX = "other.";

// ---------------------------------------------------------------------------
// Structured-output schema
// ---------------------------------------------------------------------------

/**
 * Sent with the request as the structured-output format. Plain JSON Schema only (type, enum,
 * required, properties, items, additionalProperties false): structured outputs reject numeric and
 * length keywords, so the 0.5 to 1 confidence range, the 20-item cap and the 20-word paraphrase are
 * enforced below instead. `code` is a free string because `other.<label>` codes are open-ended.
 * safety_flag comes first so the model settles it before writing any items.
 */
export const EXTRACTION_JSON_SCHEMA = {
  type: "object",
  properties: {
    safety_flag: { type: "boolean" },
    turning_point_stage: { type: "string", enum: [...STAGES] },
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          code: { type: "string" },
          polarity: { type: "string", enum: [...POLARITIES] },
          kind: { type: "string", enum: [...KINDS] },
          stage: { type: "string", enum: [...STAGES] },
          paraphrase: { type: "string" },
          specificity: { type: "integer", enum: [...SPECIFICITY_LEVELS] },
          confidence: { type: "number" },
        },
        required: ["code", "polarity", "kind", "stage", "paraphrase", "specificity", "confidence"],
        additionalProperties: false,
      },
    },
  },
  required: ["safety_flag", "turning_point_stage", "items"],
  additionalProperties: false,
} as const;

// ---------------------------------------------------------------------------
// Shape (zod)
// ---------------------------------------------------------------------------

/** Field types only: allowed values are checked per item, so a bad value drops one item, not the reply. */
const ReplyItemSchema = z.object({
  code: z.string(),
  polarity: z.string(),
  kind: z.string(),
  stage: z.string(),
  /** Null or missing just means no paraphrase. */
  paraphrase: z.string().nullish(),
  specificity: z.number(),
  confidence: z.number(),
});

export const ExtractionReplySchema = z.object({
  safety_flag: z.boolean(),
  /** Anything but a stage becomes null (readTurningPointStage), so it never invalidates a reply. */
  turning_point_stage: z.unknown().optional(),
  items: z.array(ReplyItemSchema),
});
export type ExtractionReply = z.infer<typeof ExtractionReplySchema>;
export type ExtractionReplyItem = z.infer<typeof ReplyItemSchema>;

export type ReplyProblem = "not_json" | "wrong_shape";

export type ParsedExtractionReply =
  | { ok: true; reply: ExtractionReply }
  /** `issues` names paths and zod codes only, never values, so it is safe to log or send back. */
  | { ok: false; problem: ReplyProblem; issues: string[] };

const MAX_ISSUES = 5;

/** A path element as a safe token: array indices as they are, keys reduced to identifier characters. */
function pathToken(part: PropertyKey): string {
  if (typeof part === "number") return String(part);
  return String(part).replace(/[^A-Za-z0-9_]/g, "").slice(0, 40) || "?";
}

function describeIssues(issues: readonly { path: readonly PropertyKey[]; code: string }[]): string[] {
  return issues.slice(0, MAX_ISSUES).map((issue) => {
    const path = issue.path.length > 0 ? issue.path.map(pathToken).join(".") : "reply";
    return `${path}: ${issue.code}`;
  });
}

/** Safety never waits for a valid reply: a flag clearly set to true counts even if the rest is malformed. */
function safetyFlagSetIn(value: unknown): boolean {
  return typeof value === "object" && value !== null && (value as Record<string, unknown>).safety_flag === true;
}

export function parseExtractionReply(text: string): ParsedExtractionReply {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, problem: "not_json", issues: [] };
  }
  const parsed = ExtractionReplySchema.safeParse(value);
  if (parsed.success) return { ok: true, reply: parsed.data };
  if (safetyFlagSetIn(value)) return { ok: true, reply: { safety_flag: true, items: [] } };
  return { ok: false, problem: "wrong_shape", issues: describeIssues(parsed.error.issues) };
}

// ---------------------------------------------------------------------------
// Values: from reply items to theme items
// ---------------------------------------------------------------------------

/** An item that passed every rule, ready to store. */
export interface ThemeItemDraft {
  code: string;
  polarity: Polarity;
  kind: Kind;
  stage: Stage;
  /** Scrubbed; null when nothing was left (or none was given). */
  paraphrase: string | null;
  specificity: Specificity;
  confidence: number;
}

export interface CleanedItems {
  items: ThemeItemDraft[];
  /** Reply items left out: invalid, under the confidence cut, duplicates, or over the cap. */
  dropped: number;
}

export interface CleanOptions {
  /** The requester's first name, removed from paraphrases and other.* labels. Never sent anywhere. */
  requesterFirstName: string | null;
}

function memberOf<T extends string>(allowed: readonly T[], value: unknown): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

function specificityOf(value: number): Specificity | null {
  return (SPECIFICITY_LEVELS as readonly number[]).includes(value) ? (value as Specificity) : null;
}

/** 0.5 to 1 inclusive. Above 1 is not a confidence at all (and the database would refuse it). */
function isConfidentEnough(confidence: number): boolean {
  return Number.isFinite(confidence) && confidence >= EXTRACTION_MIN_CONFIDENCE && confidence <= 1;
}

/**
 * The code's canonical text: accents dropped and lower-cased; in the part after the first dot,
 * spaces and hyphens become underscores and anything else that isn't a letter, digit or underscore
 * is stripped. "Other.Talked About Exes!" gives "other.talked_about_exes". Null without a group.
 */
function canonicalCode(raw: string): string | null {
  const folded = raw.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().trim();
  const dot = folded.indexOf(".");
  if (dot <= 0) return null;
  const group = folded.slice(0, dot).trim();
  const label = folded
    .slice(dot + 1)
    .trim()
    .replace(/[\s‐-―-]+/gu, "_")
    .replace(/[^a-z0-9_]/g, "")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
  if (!/^[a-z]+$/.test(group) || label === "") return null;
  return `${group}.${label}`;
}

/**
 * An `other.` code's label with the words that may never be stored taken out: words that are only
 * digits, and the requester's name. Codes are stored in plain text for as long as the account exists
 * and staff read the labels, so they must not carry a name or a number like a phone or an age.
 */
function cleanOtherLabel(canonical: string, nameWords: ReadonlySet<string>): string {
  const words = canonical
    .slice(OTHER_PREFIX.length)
    .split("_")
    .filter((word) => word !== "" && !/^\d+$/.test(word) && !nameWords.has(word));
  return `${OTHER_PREFIX}${words.join("_")}`;
}

/** A cleaned label that may be stored: 3 to 6 words, not too long, and not a taxonomy code in disguise. */
function isStorableOtherLabel(code: string): boolean {
  return code.length <= MAX_CODE_LENGTH && !isTaxonomyCode(code) && OTHER_LABEL_PATTERN.test(code);
}

/** Why a code can't be stored. */
export type ThemeCodeProblem = Extract<ItemDropReason, "unknown_code" | "side_not_used" | "bad_other_label">;

/**
 * The code to store, or why it can't be: a taxonomy code with a display line on this polarity's side,
 * or an other.* label of 3 to 6 words (either polarity). A problem carries the code as far as it got
 * (the canonical code, or the cleaned label), or null when it wasn't a code at all.
 */
export function classifyThemeCode(
  raw: string,
  polarity: Polarity,
  nameWords: ReadonlySet<string> = new Set(),
): { code: string } | { problem: ThemeCodeProblem; code: string | null } {
  const canonical = canonicalCode(raw);
  if (canonical === null) return { problem: "unknown_code", code: null };
  if (isTaxonomyCode(canonical)) return displayLine(canonical, polarity) === null ? { problem: "side_not_used", code: canonical } : { code: canonical };
  if (!canonical.startsWith(OTHER_PREFIX)) return { problem: "unknown_code", code: canonical };
  const label = cleanOtherLabel(canonical, nameWords);
  return isStorableOtherLabel(label) ? { code: label } : { problem: "bad_other_label", code: label };
}

/** The code to store, or null to drop the item (classifyThemeCode, without the reason). */
export function normalizeThemeCode(raw: string, polarity: Polarity, nameWords: ReadonlySet<string> = new Set()): string | null {
  const classified = classifyThemeCode(raw, polarity, nameWords);
  return "problem" in classified ? null : classified.code;
}

/** A reply item that passed every rule on its own, and where it was in the reply. */
interface Candidate {
  index: number;
  raw: ExtractionReplyItem;
  draft: ThemeItemDraft;
}

/** 0.5 to 1 is a confidence the item can be kept with; under 0.5 it is too unsure; anything else isn't one. */
function confidenceProblem(confidence: number): "low_confidence" | "confidence_out_of_range" | null {
  if (isConfidentEnough(confidence)) return null;
  return Number.isFinite(confidence) && confidence >= 0 && confidence < EXTRACTION_MIN_CONFIDENCE ? "low_confidence" : "confidence_out_of_range";
}

/** The item as a theme to store, or the first rule it fails, in the order they are checked. */
function judgeItem(
  item: ExtractionReplyItem,
  nameWords: ReadonlySet<string>,
  options: CleanOptions,
): { draft: ThemeItemDraft } | { reason: ItemDropReason; normalizedCode: string | null } {
  const confidence = confidenceProblem(item.confidence);
  if (confidence) return { reason: confidence, normalizedCode: null };
  const polarity = memberOf(POLARITIES, item.polarity);
  if (!polarity) return { reason: "invalid_polarity", normalizedCode: null };
  const kind = memberOf(KINDS, item.kind);
  if (!kind) return { reason: "invalid_kind", normalizedCode: null };
  const stage = memberOf(STAGES, item.stage);
  if (!stage) return { reason: "invalid_stage", normalizedCode: null };
  const specificity = specificityOf(item.specificity);
  if (specificity === null) return { reason: "invalid_specificity", normalizedCode: null };
  const classified = classifyThemeCode(item.code, polarity, nameWords);
  if ("problem" in classified) return { reason: classified.problem, normalizedCode: classified.code };
  return {
    draft: {
      code: classified.code,
      polarity,
      kind,
      stage,
      specificity,
      confidence: item.confidence,
      paraphrase: scrubParaphrase(item.paraphrase, options),
    },
  };
}

/**
 * One item per code and polarity: the more confident one, the first on a tie. Each slot keeps its
 * first item's place. Every item that lost a slot is returned with the slot it lost.
 */
function dedupeByCodeAndPolarity(candidates: readonly Candidate[]): { slots: Candidate[]; losers: { loser: Candidate; slot: number }[] } {
  const slots: Candidate[] = [];
  const slotByKey = new Map<string, number>();
  const losers: { loser: Candidate; slot: number }[] = [];
  for (const candidate of candidates) {
    const key = `${candidate.draft.code} ${candidate.draft.polarity}`;
    const slot = slotByKey.get(key);
    if (slot === undefined) {
      slotByKey.set(key, slots.length);
      slots.push(candidate);
    } else if (candidate.draft.confidence > slots[slot]!.draft.confidence) {
      losers.push({ loser: slots[slot]!, slot });
      slots[slot] = candidate;
    } else {
      losers.push({ loser: candidate, slot });
    }
  }
  return { slots, losers };
}

/** The `max` most confident slots (earlier first on ties), in their order; the rest are cut. */
function capByConfidence(slots: readonly Candidate[], max: number): { kept: Candidate[]; cut: Candidate[] } {
  if (slots.length <= max) return { kept: [...slots], cut: [] };
  const ranked = slots
    .map((candidate, slot) => ({ candidate, slot }))
    .sort((a, b) => b.candidate.draft.confidence - a.candidate.draft.confidence || a.slot - b.slot);
  const keep = new Set(ranked.slice(0, max).map(({ slot }) => slot));
  return { kept: slots.filter((_, slot) => keep.has(slot)), cut: slots.filter((_, slot) => !keep.has(slot)) };
}

function droppedAs(candidate: Candidate, reason: "duplicate" | "over_cap", duplicateOf: number | null = null): DroppedItem {
  return { index: candidate.index, item: candidate.raw, reason, normalizedCode: candidate.draft.code, duplicateOf };
}

/**
 * Applies every value rule to a valid reply's items (spec field table; confidence cut; one item per
 * code and side; 20-item cap) and says what became of each: the themes kept, with their place in the
 * reply, and every other item with the first rule it failed. A duplicate names the item kept in its
 * place. Dropped items come in reply order.
 */
export function explainExtractionItems(items: readonly ExtractionReplyItem[], options: CleanOptions): ExplainedItems {
  const nameWords = requesterNameWords(options.requesterFirstName);
  const dropped: DroppedItem[] = [];
  const candidates: Candidate[] = [];
  items.forEach((item, index) => {
    const judged = judgeItem(item, nameWords, options);
    if ("draft" in judged) candidates.push({ index, raw: item, draft: judged.draft });
    else dropped.push({ index, item, reason: judged.reason, normalizedCode: judged.normalizedCode, duplicateOf: null });
  });
  const { slots, losers } = dedupeByCodeAndPolarity(candidates);
  for (const { loser, slot } of losers) dropped.push(droppedAs(loser, "duplicate", slots[slot]!.index));
  const { kept, cut } = capByConfidence(slots, EXTRACTION_MAX_ITEMS);
  for (const candidate of cut) dropped.push(droppedAs(candidate, "over_cap"));
  dropped.sort((a, b) => a.index - b.index);
  return { kept: kept.map(({ index, draft }) => ({ index, item: draft })), dropped };
}

/** A reply with safety_flag set: its items are never looked at, so every one is dropped for the flag. */
export function explainFlaggedItems(items: readonly ExtractionReplyItem[]): ExplainedItems {
  return { kept: [], dropped: items.map((item, index) => ({ index, item, reason: "safety_flag_set", normalizedCode: null, duplicateOf: null })) };
}

/** Applies every value rule to a valid reply's items: the themes to store, and how many were dropped. */
export function cleanExtractionItems(items: readonly ExtractionReplyItem[], options: CleanOptions): CleanedItems {
  const { kept, dropped } = explainExtractionItems(items, options);
  return { items: kept.map(({ item }) => item), dropped: dropped.length };
}

/**
 * The interview's turning point: a stage, or null for anything else. For a link made for an ending
 * it is always "unspecified" (spec: the stages describe a single date).
 */
export function readTurningPointStage(value: unknown, context: ResponderContext): Stage | null {
  if (context === "ended_after_dates") return "unspecified";
  return memberOf(STAGES, value);
}
