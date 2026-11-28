import { z } from "zod";
import {
  KINDS,
  POLARITIES,
  STAGES,
  type Kind,
  type Polarity,
  type ResponderContext,
  type Stage,
} from "@/lib/domain";
import { displayLine, isTaxonomyCode, OTHER_LABEL_PATTERN } from "@/lib/taxonomy";
import { requesterNameWords, scrubParaphrase } from "./scrub";

/**
 * The shape of an extraction reply, and the rules that turn it into theme items
 * (spec: Themes, pooling and reports > Extraction, field table).
 *
 * Two layers, so one bad item never costs the rest of a good reply:
 * 1. Shape (zod): the reply is an object with a boolean safety_flag and an array of items whose
 *    fields have the right types. A reply that fails is invalid as a whole; the caller retries once.
 * 2. Values (cleanExtractionItems): each item's code, polarity, kind, stage, specificity and
 *    confidence must be allowed values. An item that fails is dropped on its own.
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
 * An `other.<label>` code, or null. Label words that are only digits, or the requester's name, are
 * removed first: codes are stored in plain text for as long as the account exists and staff read
 * the labels, so they must not carry a name or a number like a phone or an age.
 */
function otherCode(canonical: string, nameWords: ReadonlySet<string>): string | null {
  if (!canonical.startsWith(OTHER_PREFIX)) return null;
  const words = canonical
    .slice(OTHER_PREFIX.length)
    .split("_")
    .filter((word) => word !== "" && !/^\d+$/.test(word) && !nameWords.has(word));
  const code = `${OTHER_PREFIX}${words.join("_")}`;
  if (code.length > MAX_CODE_LENGTH || isTaxonomyCode(code) || !OTHER_LABEL_PATTERN.test(code)) return null;
  return code;
}

/**
 * The code to store, or null to drop the item: a taxonomy code with a display line on this
 * polarity's side, or an other.* label of 3 to 6 words (either polarity).
 */
export function normalizeThemeCode(raw: string, polarity: Polarity, nameWords: ReadonlySet<string> = new Set()): string | null {
  const canonical = canonicalCode(raw);
  if (canonical === null) return null;
  if (isTaxonomyCode(canonical)) return displayLine(canonical, polarity) === null ? null : canonical;
  return otherCode(canonical, nameWords);
}

function validateItem(item: ExtractionReplyItem, nameWords: ReadonlySet<string>, options: CleanOptions): ThemeItemDraft | null {
  if (!isConfidentEnough(item.confidence)) return null;
  const polarity = memberOf(POLARITIES, item.polarity);
  const kind = memberOf(KINDS, item.kind);
  const stage = memberOf(STAGES, item.stage);
  const specificity = specificityOf(item.specificity);
  if (!polarity || !kind || !stage || specificity === null) return null;
  const code = normalizeThemeCode(item.code, polarity, nameWords);
  if (!code) return null;
  return {
    code,
    polarity,
    kind,
    stage,
    specificity,
    confidence: item.confidence,
    paraphrase: scrubParaphrase(item.paraphrase, options),
  };
}

/** One item per code and polarity: the more confident one, the first on a tie. Order is kept. */
function dedupeByCodeAndPolarity(items: readonly ThemeItemDraft[]): ThemeItemDraft[] {
  const kept: ThemeItemDraft[] = [];
  const indexByKey = new Map<string, number>();
  for (const item of items) {
    const key = `${item.code} ${item.polarity}`;
    const index = indexByKey.get(key);
    if (index === undefined) {
      indexByKey.set(key, kept.length);
      kept.push(item);
    } else if (item.confidence > kept[index]!.confidence) {
      kept[index] = item;
    }
  }
  return kept;
}

/** The `max` most confident items (earlier first on ties), in their original order. */
function capByConfidence(items: readonly ThemeItemDraft[], max: number): ThemeItemDraft[] {
  if (items.length <= max) return [...items];
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => b.item.confidence - a.item.confidence || a.index - b.index)
    .slice(0, max)
    .sort((a, b) => a.index - b.index)
    .map(({ item }) => item);
}

/** Applies every value rule to a valid reply's items (spec field table; confidence cut; 20-item cap). */
export function cleanExtractionItems(items: readonly ExtractionReplyItem[], options: CleanOptions): CleanedItems {
  const nameWords = requesterNameWords(options.requesterFirstName);
  const valid = items
    .map((item) => validateItem(item, nameWords, options))
    .filter((item): item is ThemeItemDraft => item !== null);
  const kept = capByConfidence(dedupeByCodeAndPolarity(valid), EXTRACTION_MAX_ITEMS);
  return { items: kept, dropped: items.length - kept.length };
}

/**
 * The interview's turning point: a stage, or null for anything else. For a link made for an ending
 * it is always "unspecified" (spec: the stages describe a single date).
 */
export function readTurningPointStage(value: unknown, context: ResponderContext): Stage | null {
  if (context === "ended_after_dates") return "unspecified";
  return memberOf(STAGES, value);
}
