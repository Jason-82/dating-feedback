import { KINDS, POLARITIES, STAGES, type Polarity } from "@/lib/domain";
import { displayLine, isTaxonomyCode, OTHER_LABEL_PATTERN } from "@/lib/taxonomy";
import type { CleanedItems, CleanOptions, ExtractionReplyItem, Specificity, ThemeItemDraft } from "@/server/extraction/schema";
import { requesterNameWords, scrubParaphrase } from "@/server/extraction/scrub";

/**
 * cleanExtractionItems and normalizeThemeCode exactly as src/server/extraction/schema.ts had them at
 * a86c39c, before they became wrappers around explainExtractionItems and classifyThemeCode. Copied
 * verbatim (constants included) so tests/extraction/explain-items.test.ts can prove that production
 * stores the same themes and counts the same drops as it did. Never change this file to make a test
 * pass: a difference is a change in what production stores.
 */

const EXTRACTION_MAX_ITEMS = 20;
/** Spec: "confidence: 0 to 1; items under 0.5 are dropped". */
const EXTRACTION_MIN_CONFIDENCE = 0.5;
const SPECIFICITY_LEVELS = [0, 1, 2] as const;

/** `other.` plus six long words fits easily; anything longer is not a label. */
const MAX_CODE_LENGTH = 80;
const OTHER_PREFIX = "other.";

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
export function legacyNormalizeThemeCode(raw: string, polarity: Polarity, nameWords: ReadonlySet<string> = new Set()): string | null {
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
  const code = legacyNormalizeThemeCode(item.code, polarity, nameWords);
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
export function legacyCleanExtractionItems(items: readonly ExtractionReplyItem[], options: CleanOptions): CleanedItems {
  const nameWords = requesterNameWords(options.requesterFirstName);
  const valid = items
    .map((item) => validateItem(item, nameWords, options))
    .filter((item): item is ThemeItemDraft => item !== null);
  const kept = capByConfidence(dedupeByCodeAndPolarity(valid), EXTRACTION_MAX_ITEMS);
  return { items: kept, dropped: items.length - kept.length };
}
