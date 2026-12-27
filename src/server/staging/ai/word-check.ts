import type { TestFoundWord, TestWordCheck } from "@/lib/contracts";

/**
 * Whether the AI's summaries hold what a written chat says they mustn't: its names, places and
 * quoted phrases (test-set/README.md, `mustNotAppear`). The app takes most of those out itself before
 * it stores a summary (extraction/scrub.ts), so a look at the stored summaries alone would hide that
 * the AI wrote them: each word is looked for in both.
 *
 * Words match whole, in a row and in any letter case, accents ignored: "Ren" isn't in "parent" nor
 * "Don" in "don't", while "Rafi" is in "Rafi's". Pure, and never part of whether a case passes.
 */
export function checkSummaries(input: {
  mustNotAppear: readonly string[];
  /** Every summary in the reply as the AI wrote it, those of the themes the app dropped included. */
  written: readonly string[];
  /** The summaries the app would have stored. */
  stored: readonly string[];
}): { check: TestWordCheck; found: TestFoundWord[] } {
  const written = input.written.map(wordsOf);
  const stored = input.stored.map(wordsOf);
  const found = input.mustNotAppear.flatMap((phrase): TestFoundWord[] => {
    const words = wordsOf(phrase);
    const isStored = stored.some((summary) => holds(summary, words));
    return isStored || written.some((summary) => holds(summary, words)) ? [{ phrase, stored: isStored }] : [];
  });
  return {
    check: { listed: input.mustNotAppear.length, written: found.length, stored: found.filter((word) => word.stored).length },
    found,
  };
}

/** The ways to write one word: "joe's" is also "joes", as people type it, and "joe". "Don't" is only "dont". */
type Word = readonly string[];

/** A text's words: letters and digits only, lower case, without accents or invisible characters. */
function wordsOf(text: string): Word[] {
  const plain = text.normalize("NFKD").replace(/[\p{M}\p{Cf}]/gu, "").toLowerCase();
  return [...plain.matchAll(/([\p{L}\p{N}]+)(?:['’](t|s|d|m|ll|re|ve)(?![\p{L}\p{N}]))?/gu)].map(([, word = "", ending]) => {
    if (ending === undefined) return [word];
    return ending === "t" ? [word + ending] : [word + ending, word];
  });
}

function holds(words: readonly Word[], phrase: readonly Word[]): boolean {
  return phrase.length > 0 && words.some((_, start) => phrase.every((word, i) => word.some((way) => words[start + i]?.includes(way))));
}
