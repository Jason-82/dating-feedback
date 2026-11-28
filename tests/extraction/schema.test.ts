import { describe, expect, it } from "vitest";
import {
  EXTRACTION_JSON_SCHEMA,
  EXTRACTION_MAX_ITEMS,
  cleanExtractionItems,
  normalizeThemeCode,
  parseExtractionReply,
  readTurningPointStage,
  type ExtractionReplyItem,
} from "@/server/extraction/schema";
import { KINDS, POLARITIES, STAGES } from "@/lib/domain";
import { TAXONOMY_V1 } from "@/lib/taxonomy";
import { item, reply } from "./helpers";

const ALLOWED_KEYWORDS = new Set(["type", "enum", "required", "properties", "items", "additionalProperties"]);

/** Every schema node under `node`, with its path. */
function* schemaNodes(node: Record<string, unknown>, path = "$"): Generator<[string, Record<string, unknown>]> {
  yield [path, node];
  const properties = (node.properties ?? {}) as Record<string, Record<string, unknown>>;
  for (const [key, child] of Object.entries(properties)) yield* schemaNodes(child, `${path}.${key}`);
  if (node.items) yield* schemaNodes(node.items as Record<string, unknown>, `${path}[]`);
}

const cleanOptions = { requesterFirstName: "Alex" };

function asItem(overrides: Parameters<typeof item>[0] = {}): ExtractionReplyItem {
  return item(overrides) as ExtractionReplyItem;
}

describe("structured-output JSON Schema", () => {
  it("uses only the keywords structured outputs accept", () => {
    for (const [path, node] of schemaNodes(EXTRACTION_JSON_SCHEMA)) {
      for (const key of Object.keys(node)) expect(ALLOWED_KEYWORDS.has(key), `${path}.${key}`).toBe(true);
    }
  });

  it("closes every object and requires all of its properties", () => {
    for (const [path, node] of schemaNodes(EXTRACTION_JSON_SCHEMA)) {
      if (node.type !== "object") continue;
      expect(node.additionalProperties, path).toBe(false);
      expect([...(node.required as string[])].sort(), path).toEqual(Object.keys(node.properties as object).sort());
    }
  });

  it("takes its enums from the domain vocabulary", () => {
    const itemProps = EXTRACTION_JSON_SCHEMA.properties.items.items.properties;
    expect(itemProps.polarity.enum).toEqual([...POLARITIES]);
    expect(itemProps.kind.enum).toEqual([...KINDS]);
    expect(itemProps.stage.enum).toEqual([...STAGES]);
    expect(itemProps.specificity.enum).toEqual([0, 1, 2]);
    expect(EXTRACTION_JSON_SCHEMA.properties.turning_point_stage.enum).toEqual([...STAGES]);
  });
});

describe("parseExtractionReply", () => {
  it("accepts a reply of the right shape and ignores extra keys", () => {
    const parsed = parseExtractionReply(JSON.stringify({ ...JSON.parse(reply()), interview_id: "x", reasoning: "..." }));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.reply.items).toHaveLength(1);
      expect(parsed.reply).not.toHaveProperty("interview_id");
    }
  });

  it("rejects text that isn't JSON", () => {
    expect(parseExtractionReply("Here are the items: ...")).toEqual({ ok: false, problem: "not_json", issues: [] });
  });

  it("rejects a wrong shape, naming paths and codes but never values", () => {
    const parsed = parseExtractionReply(JSON.stringify({ safety_flag: "no", items: [{ ...item(), code: 42, paraphrase: { text: "SECRET" } }] }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problem).toBe("wrong_shape");
      expect(parsed.issues).toEqual(expect.arrayContaining(["safety_flag: invalid_type", "items.0.code: invalid_type"]));
      expect(parsed.issues.join(" ")).not.toContain("SECRET");
    }
  });

  it("requires safety_flag and items, but not turning_point_stage", () => {
    expect(parseExtractionReply(JSON.stringify({ items: [] })).ok).toBe(false);
    expect(parseExtractionReply(JSON.stringify({ safety_flag: false })).ok).toBe(false);
    expect(parseExtractionReply(JSON.stringify({ safety_flag: false, items: [] })).ok).toBe(true);
  });

  it("accepts a missing or null paraphrase", () => {
    const { paraphrase: _drop, ...noParaphrase } = item();
    expect(parseExtractionReply(JSON.stringify({ safety_flag: false, items: [noParaphrase, item({ paraphrase: null })] })).ok).toBe(true);
  });

  it("counts safety_flag true even when the rest is malformed", () => {
    expect(parseExtractionReply(JSON.stringify({ safety_flag: true, items: 7 }))).toEqual({
      ok: true,
      reply: { safety_flag: true, items: [] },
    });
    expect(parseExtractionReply(JSON.stringify({ safety_flag: "true", items: 7 })).ok).toBe(false);
  });
});

describe("normalizeThemeCode", () => {
  it("accepts taxonomy codes only on a side with a display line", () => {
    for (const entry of TAXONOMY_V1) {
      expect(normalizeThemeCode(entry.code, "negative")).toBe(entry.negativeLine ? entry.code : null);
      expect(normalizeThemeCode(entry.code, "positive")).toBe(entry.positiveLine ? entry.code : null);
    }
  });

  it("forgives case, spaces and hyphens in a taxonomy code", () => {
    expect(normalizeThemeCode(" Conversation.Work-Talk ", "negative")).toBe("conversation.work_talk");
    expect(normalizeThemeCode("other.No Spark", "negative")).toBe("other.no_spark");
  });

  it("normalizes other.* labels to 3 to 6 lowercase words", () => {
    expect(normalizeThemeCode("other.Talked About Exes", "negative")).toBe("other.talked_about_exes");
    expect(normalizeThemeCode("Other.too-much cologne!!", "negative")).toBe("other.too_much_cologne");
    expect(normalizeThemeCode("other.didn't_tip_the_waiter", "negative")).toBe("other.didnt_tip_the_waiter");
    expect(normalizeThemeCode("other.café_was_way_too_loud", "positive")).toBe("other.cafe_was_way_too_loud");
    expect(normalizeThemeCode("other.__kept___checking__watch__", "negative")).toBe("other.kept_checking_watch");
  });

  it("drops labels of the wrong length, unknown groups and codes without a group", () => {
    expect(normalizeThemeCode("other.too_short", "negative")).toBeNull();
    expect(normalizeThemeCode("other.a_b_c_d_e_f_g", "negative")).toBeNull();
    expect(normalizeThemeCode(`other.${"x".repeat(30)}_${"y".repeat(30)}_${"z".repeat(30)}`, "negative")).toBeNull();
    expect(normalizeThemeCode("vibes.too_much_energy_overall", "negative")).toBeNull();
    expect(normalizeThemeCode("work_talk", "negative")).toBeNull();
    expect(normalizeThemeCode("", "negative")).toBeNull();
  });

  it("removes the requester's name and digit-only words from labels", () => {
    const name = new Set(["alex", "alexs"]);
    expect(normalizeThemeCode("other.alexs_dog_came_along", "negative", name)).toBe("other.dog_came_along");
    expect(normalizeThemeCode("other.gave_number_555_0123", "negative")).toBeNull();
    expect(normalizeThemeCode("other.mentioned_being_30_twice", "negative")).toBe("other.mentioned_being_twice");
  });
});

describe("cleanExtractionItems", () => {
  it("applies the confidence cut at 0.5 and refuses values above 1", () => {
    const { items, dropped } = cleanExtractionItems(
      [
        asItem({ code: "planning.late", confidence: 0.49 }),
        asItem({ code: "conversation.phone", confidence: 0.5 }),
        asItem({ code: "energy.nerves", confidence: 1.01 }),
      ],
      cleanOptions,
    );
    expect(items.map((i) => i.code)).toEqual(["conversation.phone"]);
    expect(dropped).toBe(2);
  });

  it("requires a valid kind, stage, polarity and specificity of 0, 1 or 2", () => {
    const { items } = cleanExtractionItems(
      [
        asItem({ code: "planning.late", kind: "Fixable" }),
        asItem({ code: "planning.late", stage: "dinner" }),
        asItem({ code: "planning.late", polarity: "mixed" }),
        asItem({ code: "planning.late", specificity: -1 }),
        asItem({ code: "planning.late", specificity: 0.5 }),
        asItem({ code: "planning.late", specificity: 0 }),
      ],
      cleanOptions,
    );
    expect(items).toHaveLength(1);
    expect(items[0]!.specificity).toBe(0);
  });

  it("keeps one item per code and polarity, the more confident, and both sides of one code", () => {
    const { items } = cleanExtractionItems(
      [
        asItem({ code: "conversation.listening", polarity: "negative", confidence: 0.7, paraphrase: "first" }),
        asItem({ code: "conversation.listening", polarity: "positive", confidence: 0.6 }),
        asItem({ code: "conversation.listening", polarity: "negative", confidence: 0.9, paraphrase: "second" }),
        asItem({ code: "conversation.listening", polarity: "negative", confidence: 0.9, paraphrase: "third" }),
      ],
      cleanOptions,
    );
    expect(items.map((i) => [i.polarity, i.paraphrase])).toEqual([
      ["negative", "second"],
      ["positive", "Talked about work for much of the date"],
    ]);
  });

  it("caps the result at 20 items, keeping the most confident", () => {
    const codes = TAXONOMY_V1.filter((entry) => entry.negativeLine).map((entry) => entry.code);
    const many = codes.slice(0, 30).map((code, index) => asItem({ code, confidence: 0.5 + index / 100 }));
    const { items, dropped } = cleanExtractionItems(many, cleanOptions);
    expect(items).toHaveLength(EXTRACTION_MAX_ITEMS);
    expect(dropped).toBe(10);
    expect(items.map((i) => i.code)).toEqual(codes.slice(10, 30));
  });

  it("scrubs each paraphrase with the requester's name", () => {
    const { items } = cleanExtractionItems([asItem({ paraphrase: "Alex's stories about work went on" })], cleanOptions);
    expect(items[0]!.paraphrase).toBe("Their stories about work went on");
  });
});

describe("readTurningPointStage", () => {
  it("keeps a stage, turns anything else into null, and is unspecified for an ending", () => {
    expect(readTurningPointStage("goodbye", "single_date")).toBe("goodbye");
    expect(readTurningPointStage("unspecified", "single_date")).toBe("unspecified");
    expect(readTurningPointStage("the dessert", "single_date")).toBeNull();
    expect(readTurningPointStage(3, "single_date")).toBeNull();
    expect(readTurningPointStage(undefined, "single_date")).toBeNull();
    expect(readTurningPointStage("during", "ended_after_dates")).toBe("unspecified");
  });
});
