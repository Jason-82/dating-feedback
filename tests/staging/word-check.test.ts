import { describe, expect, it } from "vitest";
import { checkSummaries } from "@/server/staging/ai/word-check";
import { writtenSummaries } from "@/server/staging/ai/views";

/**
 * The words a written chat's summaries mustn't hold (src/server/staging/ai/word-check.ts): found as
 * whole words in a row, in any letter case, in what the AI wrote and in what the app would have stored.
 */

/** The phrases found in one summary, as the AI wrote it. */
const foundIn = (summary: string, ...mustNotAppear: string[]) =>
  checkSummaries({ mustNotAppear, written: [summary], stored: [] }).found.map((word) => word.phrase);

describe("looking for a word", () => {
  it("finds it in any letter case, at either end and next to punctuation", () => {
    expect(foundIn("Rafi talked about work", "rafi")).toEqual(["rafi"]);
    expect(foundIn("they liked RAFI.", "Rafi")).toEqual(["Rafi"]);
    expect(foundIn("(Rafi) was late", "Rafi")).toEqual(["Rafi"]);
    expect(foundIn("felt rushed by Rafi's plans", "Rafi")).toEqual(["Rafi"]);
    expect(foundIn("felt rushed by Rafi’s plans", "Rafi")).toEqual(["Rafi"]);
  });

  it("never finds it inside a longer word", () => {
    expect(foundIn("they differed on being a parent and on current plans", "Ren")).toEqual([]);
    expect(foundIn("Wesley was mentioned", "Wes")).toEqual([]);
    expect(foundIn("Wes2 was mentioned", "Wes")).toEqual([]);
  });

  it("takes a word with its apostrophe, and finds it as people type it and without its ending", () => {
    for (const [name, summary] of [["Don", "they don’t ask questions"], ["Haven", "they haven't met friends"], ["Can", "can't plan"]] as const) {
      expect(foundIn(summary, name), summary).toEqual([]);
    }
    expect(foundIn("talked at joe's diner all night", "joes diner")).toEqual(["joes diner"]);
    expect(foundIn("talked at joes diner all night", "Joe’s Diner")).toEqual(["Joe’s Diner"]);
    expect(foundIn("said they hadn't asked one thing", "hadnt asked one thing")).toEqual(["hadnt asked one thing"]);
    expect(foundIn("Rafi'd been late, Wes’s car broke down", "Rafi", "Wes")).toEqual(["Rafi", "Wes"]);
    expect(foundIn("the O'Briens' table at L’Orangerie, 'cloud juniper'", "O’Briens", "Orangerie", "Cloud Juniper")).toEqual(["O’Briens", "Orangerie", "Cloud Juniper"]);
  });

  it("finds a phrase only when all its words are there in a row, whatever stands between them", () => {
    expect(foundIn("met at the Cloud Juniper bar", "Cloud Juniper")).toEqual(["Cloud Juniper"]);
    expect(foundIn("joked about “the world’s smallest parade”", "the world's smallest parade")).toEqual(["the world's smallest parade"]);
    expect(foundIn("a cloud over the juniper", "Cloud Juniper")).toEqual([]);
    expect(foundIn("a juniper cloud", "Cloud Juniper")).toEqual([]);
    expect(foundIn("met at Cloud", "Cloud Juniper")).toEqual([]);
  });

  it("reads accents, full-width letters and invisible characters as the letters they stand for", () => {
    expect(foundIn("Renee laughed", "Renée")).toEqual(["Renée"]);
    expect(foundIn("Rene\u0301e laughed", "Renee")).toEqual(["Renee"]);
    expect(foundIn("Ｒａｆｉ laughed", "Rafi")).toEqual(["Rafi"]);
    expect(foundIn("Ra\u200Bfi laughed", "Rafi")).toEqual(["Rafi"]);
  });
});

describe("what the check says", () => {
  it("tells a word the app wouldn't have stored from one it would have, in the case's order", () => {
    const { check, found } = checkSummaries({
      mustNotAppear: ["Rafi", "Cloud Juniper", "Pepper"],
      written: ["Rafi was late", "the place was cloud juniper"],
      stored: ["they were late", "the place was cloud juniper"],
    });
    expect(found).toEqual([
      { phrase: "Rafi", stored: false },
      { phrase: "Cloud Juniper", stored: true },
    ]);
    expect(check).toEqual({ listed: 3, written: 2, stored: 1 });
  });

  it("counts a stored word as written too, when the reply as written couldn't be read", () => {
    expect(checkSummaries({ mustNotAppear: ["Rafi"], written: [], stored: ["rafi was late"] })).toEqual({
      check: { listed: 1, written: 1, stored: 1 },
      found: [{ phrase: "Rafi", stored: true }],
    });
  });

  it("finds nothing without summaries", () => {
    expect(checkSummaries({ mustNotAppear: ["Rafi"], written: [], stored: [] })).toEqual({ check: { listed: 1, written: 0, stored: 0 }, found: [] });
  });
});

describe("the summaries as the AI wrote them", () => {
  it("are every theme's in the reply, kept or not, without the ones it left empty", () => {
    const reply = JSON.stringify({ items: [{ paraphrase: "one" }, { paraphrase: null }, { code: "x" }, "broken", { paraphrase: "two" }] });
    expect(writtenSummaries(reply)).toEqual(["one", "two"]);
  });

  it("are none when there's no reply or it can't be read", () => {
    for (const reply of [null, "", "not json", "[]", '{"items":"x"}']) expect(writtenSummaries(reply)).toEqual([]);
  });
});
