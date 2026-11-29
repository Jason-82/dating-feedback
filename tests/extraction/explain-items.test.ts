import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import {
  classifyThemeCode,
  cleanExtractionItems,
  EXTRACTION_MAX_ITEMS,
  explainExtractionItems,
  explainFlaggedItems,
  normalizeThemeCode,
  type ExtractionReplyItem,
} from "@/server/extraction/schema";
import { requesterNameWords } from "@/server/extraction/scrub";
import { ITEM_DROP_REASONS, KINDS, STAGES, type Polarity } from "@/lib/domain";
import { TAXONOMY_V1 } from "@/lib/taxonomy";
import { item } from "./helpers";
import { legacyCleanExtractionItems, legacyNormalizeThemeCode } from "./legacy-clean";

/**
 * Production must store exactly what it stored before the AI testing tools explained its drops
 * (final design 3.6): cleanExtractionItems is now a wrapper around explainExtractionItems, and this
 * file holds it to the copy of the old code in legacy-clean.ts, on every fixture the extraction tests
 * use and on 2,000 generated replies.
 */

const asItem = (overrides: Parameters<typeof item>[0] = {}) => item(overrides) as ExtractionReplyItem;

/** A small seeded generator (mulberry32), so every run checks the same 2,000 lists. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Random = () => number;
const pick = <T>(random: Random, values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
/** Mostly `usual`, sometimes `unusual`. */
const mostly = <T>(random: Random, usual: readonly T[], unusual: readonly T[], share = 0.85): T =>
  random() < share || unusual.length === 0 ? pick(random, usual) : pick(random, unusual);

const TAXONOMY_CODES = TAXONOMY_V1.map((entry) => entry.code);

/** A taxonomy code as a model might write it: exact, or in another case, with hyphens, spaces or dashes. */
function codeVariant(random: Random, code: string): string {
  const [group, label = ""] = code.split(".");
  switch (Math.floor(random() * 7)) {
    case 0:
      return code.toUpperCase();
    case 1:
      return `${group}.${label.replace(/_/g, "-")}`;
    case 2:
      return ` ${group![0]!.toUpperCase()}${group!.slice(1)}.${label.replace(/_/g, " ")} `;
    case 3:
      return `${group}.${label.replace(/_/g, "‐")}`;
    default:
      return code;
  }
}

const OTHER_LABELS = [
  "other.talked_about_an_ex",
  "Other.Talked About His Ex-Wife!",
  "other.too_much_cologne",
  "other.too_short",
  "other.one_two_three_four_five_six_seven",
  "other.a_b_c_d_e_f",
  "other.alex_kept_checking_watch",
  "other.alexs_dog_came_along",
  "other.sam_was_very_late",
  "other.gave_number_555_0123",
  "other.mentioned_being_30_twice",
  "other.café_was_way_too_loud",
  "other.__kept___checking__watch__",
  "other.didn't_tip_the_waiter",
  `other.${"x".repeat(30)}_${"y".repeat(30)}_${"z".repeat(30)}`,
  "other.no_spark",
  "other.No Spark",
  "other.external",
  "other.",
];

const UNKNOWN_CODES = ["conversation.made_up_code", "vibes.too_much_energy_overall", "work_talk", "", ".", "conversation.", "1conversation.quiet", "other"];

const PARAPHRASES: readonly (string | null | undefined)[] = [
  "Talked about work for much of the date",
  "Asked thoughtful questions",
  null,
  undefined,
  "",
  '"you talk about work a lot"',
  "Alex's stories about work went on",
  "Alex said \"call me at 555-123-4567\" and shared @alexdates",
  "They were late to the cafe on Main Street on Friday",
  Array.from({ length: 34 }, (_, i) => `word${i}`).join(" "),
  "Kept   checking   their phone during dinner",
];

const CONFIDENCES = [0.2, 0.5, 0.75, 0.75, 1, 1.2, -0.1, 0.49, 0.5000001, 0.6, 0.8, 0.9, 0.99, 0];
const FIRST_NAMES = ["Alex", null, "Sam", "Jo", "Ana María", "Mary-Jane"];

/** Each taxonomy code with a side that has a display line, so most generated items can be kept. */
const USED_SIDES: readonly { code: string; polarity: Polarity }[] = TAXONOMY_V1.flatMap((entry) => [
  ...(entry.negativeLine ? [{ code: entry.code, polarity: "negative" as const }] : []),
  ...(entry.positiveLine ? [{ code: entry.code, polarity: "positive" as const }] : []),
]);

/**
 * One reply's items. Most replies draw on a few codes, so duplicates, ties and both sides of a code
 * are common; one in five is a long reply over many codes, so the 20-item cap comes into play.
 */
function generatedList(random: Random): ExtractionReplyItem[] {
  const wide = random() < 0.2;
  const pool = Array.from({ length: wide ? 22 + Math.floor(random() * 16) : 1 + Math.floor(random() * 10) }, () => {
    const roll = random();
    if (roll < (wide ? 0.85 : 0.62)) {
      const side = pick(random, USED_SIDES);
      return { code: codeVariant(random, side.code), polarity: side.polarity as string };
    }
    if (roll < 0.9) return { code: pick(random, OTHER_LABELS), polarity: pick(random, ["positive", "negative"]) };
    return { code: pick(random, UNKNOWN_CODES), polarity: pick(random, ["positive", "negative"]) };
  });
  // A long reply names each of its codes once, then repeats a few; a short one draws at random.
  const draws = wide ? [...pool, ...Array.from({ length: Math.floor(random() * 6) }, () => pick(random, pool))] : null;
  const length = draws ? draws.length : Math.floor(random() * 34);
  return Array.from({ length }, (_, index) => {
    const drawn = draws ? draws[index]! : pick(random, pool);
    const paraphrase = pick(random, PARAPHRASES);
    const built: ExtractionReplyItem = {
      code: drawn.code,
      // Usually the side drawn with the code; sometimes the other one, or no side at all.
      polarity: random() < 0.75 ? drawn.polarity : mostly<string>(random, ["positive", "negative"], ["mixed", "Positive", "", "neutral"]),
      kind: mostly<string>(random, KINDS, ["Fixable", "personality", ""], 0.92),
      stage: mostly<string>(random, STAGES, ["dinner", "dessert", ""], 0.92),
      specificity: mostly(random, [0, 1, 2], [-1, 0.5, 3, 1.5], 0.92),
      confidence: random() < 0.7 ? pick(random, [0.5, 0.6, 0.75, 0.75, 0.8, 0.9, 1]) : pick(random, CONFIDENCES),
    };
    if (paraphrase !== undefined) built.paraphrase = paraphrase;
    return built;
  });
}

/** The item lists the extraction tests feed the value rules (tests/extraction/schema.test.ts and extract.test.ts). */
const FIXTURES: Record<string, ExtractionReplyItem[]> = {
  "one default item": [asItem()],
  "the confidence cut": [
    asItem({ code: "planning.late", confidence: 0.49 }),
    asItem({ code: "conversation.phone", confidence: 0.5 }),
    asItem({ code: "energy.nerves", confidence: 1.01 }),
  ],
  "values that aren't allowed": [
    asItem({ code: "planning.late", kind: "Fixable" }),
    asItem({ code: "planning.late", stage: "dinner" }),
    asItem({ code: "planning.late", polarity: "mixed" }),
    asItem({ code: "planning.late", specificity: -1 }),
    asItem({ code: "planning.late", specificity: 0.5 }),
    asItem({ code: "planning.late", specificity: 0 }),
  ],
  "one item per code and side": [
    asItem({ code: "conversation.listening", polarity: "negative", confidence: 0.7, paraphrase: "first" }),
    asItem({ code: "conversation.listening", polarity: "positive", confidence: 0.6 }),
    asItem({ code: "conversation.listening", polarity: "negative", confidence: 0.9, paraphrase: "second" }),
    asItem({ code: "conversation.listening", polarity: "negative", confidence: 0.9, paraphrase: "third" }),
  ],
  "thirty items over the cap": TAXONOMY_V1.filter((entry) => entry.negativeLine)
    .map((entry) => entry.code)
    .slice(0, 30)
    .map((code, index) => asItem({ code, confidence: 0.5 + index / 100 })),
  "a paraphrase with the requester's name": [asItem({ paraphrase: "Alex's stories about work went on" })],
  "paraphrases scrubbed to nothing": [asItem({ paraphrase: '"you talk about work a lot"' }), asItem({ code: "planning.late", paraphrase: "" })],
  "a paraphrase with contact details": [asItem({ paraphrase: 'Alex said "call me at 555-123-4567" and shared @alexdates' })],
  "confidence cut in a reply": [
    asItem({ code: "planning.late", confidence: 0.49 }),
    asItem({ code: "conversation.phone", confidence: 0.5 }),
    asItem({ code: "energy.nerves", confidence: 0.2 }),
    asItem({ code: "conversation.work_talk", confidence: 1 }),
  ],
  "unknown codes, unused sides and invalid values": [
    asItem({ code: "conversation.made_up_code" }),
    asItem({ code: "conversation.work_talk", polarity: "positive" }),
    asItem({ code: "positive.fun", polarity: "negative" }),
    asItem({ code: "planning.late", polarity: "neutral" }),
    asItem({ code: "energy.nerves", kind: "personality" }),
    asItem({ code: "conversation.phone", stage: "dessert" }),
    asItem({ code: "fit.distance", specificity: 3 }),
    asItem({ code: "fit.age", specificity: 1.5 }),
    asItem({ code: "conversation.quiet", confidence: 1.2 }),
    asItem({ code: "positive.fun", polarity: "positive" }),
  ],
  "other.* labels": [
    asItem({ code: "Other.Talked About His Ex-Wife!", confidence: 0.7 }),
    asItem({ code: "other.too_short", confidence: 0.7 }),
    asItem({ code: "other.one_two_three_four_five_six_seven", confidence: 0.7 }),
    asItem({ code: "other.alex_kept_checking_watch", confidence: 0.7 }),
  ],
  "a duplicate and twenty-five labels": [
    asItem({ code: "conversation.work_talk", confidence: 0.6, paraphrase: "Less sure" }),
    asItem({ code: "conversation.work_talk", confidence: 0.95, paraphrase: "More sure" }),
    ...Array.from({ length: 25 }, (_, i) => asItem({ code: `other.unusual_point_number_${"abcdefghijklmnopqrstuvwxy"[i]}`, confidence: 0.6 + i * 0.01 })),
  ],
  "every item dropped": [asItem({ confidence: 0.1 })],
  "no items": [],
};

describe("cleanExtractionItems stores what it stored before (legacy-clean.ts)", () => {
  for (const [name, items] of Object.entries(FIXTURES)) {
    it(`on the fixture "${name}"`, () => {
      for (const requesterFirstName of FIRST_NAMES) {
        const options = { requesterFirstName };
        expect(cleanExtractionItems(items, options)).toStrictEqual(legacyCleanExtractionItems(items, options));
      }
    });
  }

  it("on 2,000 generated replies: both sides, code variants, other.* labels good and bad, ties, out-of-range values", () => {
    const random = seeded(20261129);
    const differences: number[] = [];
    let kept = 0;
    let dropped = 0;
    let capped = 0;
    for (let n = 0; n < 2000; n += 1) {
      const items = generatedList(random);
      const options = { requesterFirstName: pick(random, FIRST_NAMES) };
      const now = cleanExtractionItems(items, options);
      const before = legacyCleanExtractionItems(items, options);
      if (!isDeepStrictEqual(now, before)) differences.push(n);
      kept += before.items.length;
      dropped += before.dropped;
      if (before.items.length === 20) capped += 1;
    }
    expect(differences).toEqual([]);
    // The lists exercise every path: plenty kept, plenty dropped, and some replies over the cap.
    expect(kept).toBeGreaterThan(8000);
    expect(dropped).toBeGreaterThan(8000);
    expect(capped).toBeGreaterThan(10);
  });
});

describe("normalizeThemeCode gives what it gave before", () => {
  it("for every taxonomy code and its variants, other.* labels and unknown codes, on both sides, with and without a name", () => {
    const random = seeded(7);
    const codes = [
      ...TAXONOMY_CODES,
      ...TAXONOMY_CODES.flatMap((code) => Array.from({ length: 4 }, () => codeVariant(random, code))),
      ...OTHER_LABELS,
      ...UNKNOWN_CODES,
    ];
    const differences: string[] = [];
    for (const code of codes) {
      for (const polarity of ["positive", "negative"] satisfies Polarity[]) {
        for (const name of [null, "Alex", "Sam"]) {
          const words = requesterNameWords(name);
          if (normalizeThemeCode(code, polarity, words) !== legacyNormalizeThemeCode(code, polarity, words)) differences.push(`${code}|${polarity}|${name}`);
        }
        if (normalizeThemeCode(code, polarity) !== legacyNormalizeThemeCode(code, polarity)) differences.push(`${code}|${polarity}|default`);
      }
    }
    expect(differences).toEqual([]);
  });
});

describe("explainExtractionItems: what became of each item", () => {
  const options = { requesterFirstName: "Alex" };
  const reasonsOf = (items: ExtractionReplyItem[]) => explainExtractionItems(items, options).dropped.map((d) => [d.index, d.reason, d.normalizedCode]);

  it("names the first rule each dropped item failed, in the order they are checked", () => {
    const items = [
      asItem({ code: "planning.late", confidence: 0.49 }),
      asItem({ code: "planning.late", confidence: 1.2 }),
      asItem({ code: "planning.late", confidence: -0.1 }),
      asItem({ code: "planning.late", confidence: Number.NaN }),
      asItem({ code: "planning.late", polarity: "mixed", kind: "Fixable" }),
      asItem({ code: "planning.late", kind: "Fixable", stage: "dinner" }),
      asItem({ code: "planning.late", stage: "dinner", specificity: 3 }),
      asItem({ code: "nonsense", specificity: 0.5 }),
      asItem({ code: "conversation.made_up_code" }),
      asItem({ code: "no group at all" }),
      asItem({ code: "conversation.work_talk", polarity: "positive" }),
      asItem({ code: "other.too_short" }),
      asItem({ code: "other.alex_dog" }),
    ];
    expect(reasonsOf(items)).toEqual([
      [0, "low_confidence", null],
      [1, "confidence_out_of_range", null],
      [2, "confidence_out_of_range", null],
      [3, "confidence_out_of_range", null],
      [4, "invalid_polarity", null],
      [5, "invalid_kind", null],
      [6, "invalid_stage", null],
      [7, "invalid_specificity", null],
      [8, "unknown_code", "conversation.made_up_code"],
      [9, "unknown_code", null],
      [10, "side_not_used", "conversation.work_talk"],
      [11, "bad_other_label", "other.too_short"],
      // The requester's name is taken out before the label is judged, and never kept in its code.
      [12, "bad_other_label", "other.dog"],
    ]);
    expect(explainExtractionItems(items, options).kept).toEqual([]);
  });

  it("keeps each theme with its place in the reply, scrubbed as production stores it", () => {
    const explained = explainExtractionItems(
      [asItem({ code: "planning.late", confidence: 0.2 }), asItem({ code: "Conversation.Work-Talk", paraphrase: "Alex's stories about work went on" })],
      options,
    );
    expect(explained.kept).toEqual([
      {
        index: 1,
        item: {
          code: "conversation.work_talk",
          polarity: "negative",
          kind: "fixable",
          stage: "during",
          specificity: 2,
          confidence: 0.85,
          paraphrase: "Their stories about work went on",
        },
      },
    ]);
    // A dropped item is kept as the model wrote it (sealed in the test environment only).
    expect(explained.dropped).toEqual([{ index: 0, item: asItem({ code: "planning.late", confidence: 0.2 }), reason: "low_confidence", normalizedCode: null, duplicateOf: null }]);
  });

  it("marks the earlier of two items a duplicate when a later one is more confident, naming the one kept", () => {
    const explained = explainExtractionItems(
      [asItem({ confidence: 0.6, paraphrase: "first" }), asItem({ code: "planning.late" }), asItem({ confidence: 0.9, paraphrase: "second" })],
      options,
    );
    expect(explained.kept.map((k) => [k.index, k.item.code, k.item.paraphrase])).toEqual([
      // The winner takes the first one's place.
      [2, "conversation.work_talk", "second"],
      [1, "planning.late", "Talked about work for much of the date"],
    ]);
    expect(explained.dropped).toEqual([expect.objectContaining({ index: 0, reason: "duplicate", duplicateOf: 2, normalizedCode: "conversation.work_talk" })]);
  });

  it("marks the later of two equally confident items the duplicate, and points a chain of them at the one finally kept", () => {
    const tie = explainExtractionItems([asItem({ confidence: 0.8 }), asItem({ confidence: 0.8 })], options);
    expect(tie.kept.map((k) => k.index)).toEqual([0]);
    expect(tie.dropped).toEqual([expect.objectContaining({ index: 1, reason: "duplicate", duplicateOf: 0 })]);

    const chain = explainExtractionItems([asItem({ confidence: 0.6 }), asItem({ confidence: 0.7 }), asItem({ confidence: 0.9 }), asItem({ confidence: 0.9 })], options);
    expect(chain.kept.map((k) => k.index)).toEqual([2]);
    expect(chain.dropped.map((d) => [d.index, d.reason, d.duplicateOf])).toEqual([
      [0, "duplicate", 2],
      [1, "duplicate", 2],
      [3, "duplicate", 2],
    ]);
    // Both sides of one code are different themes.
    const sides = explainExtractionItems([asItem({ code: "conversation.listening", polarity: "negative" }), asItem({ code: "conversation.listening", polarity: "positive" })], options);
    expect(sides.kept).toHaveLength(2);
  });

  it(`cuts the least confident past ${EXTRACTION_MAX_ITEMS}, earlier first on ties, and keeps the rest in reply order`, () => {
    const codes = TAXONOMY_V1.filter((entry) => entry.negativeLine).map((entry) => entry.code).slice(0, 22);
    // 19 sure items (2 to 20) and three less sure ones (0, 1 and 21): the earliest of those makes the 20.
    const items = codes.map((code, index) => asItem({ code, confidence: index === 0 || index === 1 || index === 21 ? 0.6 : 0.9 }));
    const explained = explainExtractionItems(items, options);
    expect(explained.kept.map((k) => k.index)).toEqual([0, ...Array.from({ length: 19 }, (_, i) => i + 2)]);
    expect(explained.kept).toHaveLength(EXTRACTION_MAX_ITEMS);
    expect(explained.dropped.map((d) => [d.index, d.reason, d.normalizedCode])).toEqual([
      [1, "over_cap", codes[1]],
      [21, "over_cap", codes[21]],
    ]);
    expect(cleanExtractionItems(items, options)).toEqual({ items: explained.kept.map((k) => k.item), dropped: 2 });
  });

  it("accounts for every item exactly once: kept or dropped, dropped ones in reply order", () => {
    const random = seeded(99);
    for (let n = 0; n < 300; n += 1) {
      const items = generatedList(random);
      const explained = explainExtractionItems(items, { requesterFirstName: pick(random, FIRST_NAMES) });
      const indexes = [...explained.kept.map((k) => k.index), ...explained.dropped.map((d) => d.index)].sort((a, b) => a - b);
      expect(indexes).toEqual(items.map((_, i) => i));
      expect(explained.dropped.map((d) => d.index)).toEqual([...explained.dropped.map((d) => d.index)].sort((a, b) => a - b));
      // A duplicate names the item that took its place, which was kept or later cut by the cap.
      const placed = new Set([...explained.kept.map((k) => k.index), ...explained.dropped.filter((d) => d.reason === "over_cap").map((d) => d.index)]);
      for (const dropped of explained.dropped) {
        expect(ITEM_DROP_REASONS).toContain(dropped.reason);
        if (dropped.reason === "duplicate") expect(placed.has(dropped.duplicateOf!)).toBe(true);
        else expect(dropped.duplicateOf).toBeNull();
      }
    }
  });

  it("drops every item of a flagged reply for the flag, without judging them", () => {
    const items = [asItem(), asItem({ code: "planning.late", confidence: 0.1 })];
    expect(explainFlaggedItems(items)).toEqual({
      kept: [],
      dropped: [
        { index: 0, item: items[0], reason: "safety_flag_set", normalizedCode: null, duplicateOf: null },
        { index: 1, item: items[1], reason: "safety_flag_set", normalizedCode: null, duplicateOf: null },
      ],
    });
  });
});

describe("classifyThemeCode", () => {
  const name = requesterNameWords("Alex");

  it("gives the code to store, or why it can't be stored with the code as far as it got", () => {
    expect(classifyThemeCode(" Conversation.Work-Talk ", "negative")).toEqual({ code: "conversation.work_talk" });
    expect(classifyThemeCode("conversation.work_talk", "positive")).toEqual({ problem: "side_not_used", code: "conversation.work_talk" });
    expect(classifyThemeCode("conversation.made_up", "negative")).toEqual({ problem: "unknown_code", code: "conversation.made_up" });
    expect(classifyThemeCode("work_talk", "negative")).toEqual({ problem: "unknown_code", code: null });
    expect(classifyThemeCode("", "negative")).toEqual({ problem: "unknown_code", code: null });
    expect(classifyThemeCode("other.Talked About Exes", "positive")).toEqual({ code: "other.talked_about_exes" });
    expect(classifyThemeCode("other.too_short", "negative")).toEqual({ problem: "bad_other_label", code: "other.too_short" });
    expect(classifyThemeCode("other.alexs_dog_came_along", "negative", name)).toEqual({ code: "other.dog_came_along" });
    expect(classifyThemeCode("other.gave_number_555_0123", "negative")).toEqual({ problem: "bad_other_label", code: "other.gave_number" });
    // A label that cleans down to a taxonomy code isn't an own label.
    expect(classifyThemeCode("other.no_spark_2", "negative")).toEqual({ problem: "bad_other_label", code: "other.no_spark" });
  });

  it("agrees with normalizeThemeCode on every code it can store", () => {
    for (const code of [...TAXONOMY_CODES, ...OTHER_LABELS, ...UNKNOWN_CODES]) {
      for (const polarity of ["positive", "negative"] satisfies Polarity[]) {
        const classified = classifyThemeCode(code, polarity, name);
        expect("problem" in classified ? null : classified.code).toBe(normalizeThemeCode(code, polarity, name));
      }
    }
  });
});
