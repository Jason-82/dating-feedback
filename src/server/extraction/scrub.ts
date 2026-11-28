/**
 * The paraphrase scrubber (spec: Themes, pooling and reports > Extraction, paraphrase field: "20 words
 * at most; no names, places, quotes or details unique to this date. Internal only").
 *
 * The extraction model is told to write paraphrases without any of that. This is the deterministic
 * backstop that runs on every paraphrase before it is encrypted and stored: it removes quoted
 * passages and quote characters, the requester's first name (we know it; the responder's name we
 * never collect), email addresses, URLs, phone numbers and @handles, then caps the result at 20 words.
 * Names and places it can't know (another person, a venue, a day) are caught by their capital
 * letter: a paraphrase with a capitalized word mid-sentence is dropped whole.
 *
 * Paraphrases exist only for quality checks and are purged after 90 days, so whenever the text can't
 * be cleaned with confidence this removes more rather than less: a paraphrase that loses a few words,
 * or is dropped (stored as null), costs nothing in any report.
 *
 * Pure functions. Nothing here logs, and nothing throws with the text.
 */

export const PARAPHRASE_MAX_WORDS = 20;

/** Far longer than any 20-word paraphrase; bounds the regex work on a misbehaving reply. */
const MAX_INPUT_CHARS = 1000;

export interface ScrubOptions {
  /** The requester's first name as stored on their account; null when unknown. */
  requesterFirstName: string | null;
}

/** The scrubbed paraphrase, or null when nothing usable is left. */
export function scrubParaphrase(raw: string | null | undefined, options: ScrubOptions): string | null {
  if (typeof raw !== "string") return null;
  let text = normalizeText(raw);
  text = removeQuotedPassages(text);
  // A quotation mark left without its partner means we can't tell where a quote starts or ends.
  if (DOUBLE_QUOTE_CHAR.test(text)) return null;
  text = removeContactDetails(text);
  text = replaceRequesterName(text, options.requesterFirstName);
  text = removeQuoteCharacters(text);
  text = truncateWords(tidy(text), PARAPHRASE_MAX_WORDS);
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  return hasLikelyProperNoun(text) ? null : text;
}

// ---------------------------------------------------------------------------
// Normalizing
// ---------------------------------------------------------------------------

/**
 * Folds what keyboards and models vary, so the patterns below see one form: compatibility
 * characters, invisible format characters (a zero-width space can hide a name from a word match),
 * control characters, and curly apostrophes inside words.
 */
function normalizeText(raw: string): string {
  const capped = Array.from(raw.normalize("NFKC")).slice(0, MAX_INPUT_CHARS).join("");
  return capped
    .replace(/\p{Cf}/gu, "")
    .replace(/\p{Cc}/gu, " ")
    .replace(/(?<=\p{L})[’‘`´](?=\p{L})/gu, "'");
}

// ---------------------------------------------------------------------------
// Quotes
// ---------------------------------------------------------------------------

/** Double-quote-like marks: straight, curly, low-9, guillemets, CJK corner brackets, full-width. */
const DOUBLE_QUOTES = "\"“”„‟«»‹›「」『』〝〞〟＂";
const DOUBLE_QUOTE_CHAR = new RegExp(`[${DOUBLE_QUOTES}]`, "u");
/** Any two double-quote-like marks and what's between them: a quote, so it goes, words and all. */
const DOUBLE_QUOTED = new RegExp(`[${DOUBLE_QUOTES}][^${DOUBLE_QUOTES}]*[${DOUBLE_QUOTES}]`, "gu");

/**
 * A single-quoted passage: the opening mark starts a word (nothing but a space or an opening bracket
 * before it) and the closing mark ends one. Apostrophes inside words ("didn't", "Alex's") are
 * neither, so ordinary text is left alone.
 */
const SINGLE_QUOTED =
  /(^|[\s([{–—-])['‘‚‛][^\s'‘’‚‛](?:[^'‘’‚‛\n]|(?<=\p{L})'(?=\p{L}))*?['’](?=$|[\s.,;:!?)\]}–—-])/gu;

function removeQuotedPassages(text: string): string {
  return text.replace(DOUBLE_QUOTED, " ").replace(SINGLE_QUOTED, "$1 ");
}

/** Quote marks that are left over; an apostrophe between two letters stays ("didn't"). */
const STRAY_SINGLE_QUOTE = /(?<!\p{L})['‘’‚‛`´′″‵‶]|['‘’‚‛`´′″‵‶](?!\p{L})/gu;

function removeQuoteCharacters(text: string): string {
  return text.replace(STRAY_SINGLE_QUOTE, "");
}

// ---------------------------------------------------------------------------
// Contact details
// ---------------------------------------------------------------------------

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const URL_WITH_SCHEME = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S*/giu;
/** "instagram.com/sam", "sams-bakery.co": a dot between word parts and a letters-only ending. */
const BARE_DOMAIN = /\b[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.[a-z]{2,24}\b(?:\/\S*)?/giu;
const HANDLE = /(^|[^\p{L}\p{N}_])@[\p{L}\p{N}_.]+/gu;
/** A run of digits with phone punctuation between them; it counts as a phone number from 7 digits. */
const PHONE_CANDIDATE = /\+?\(?\d[\d\s().‐-―-]{5,}\d/g;
const PHONE_MIN_DIGITS = 7;

/** Emails go first (they contain an @ and a domain), then links, then handles and phone numbers. */
function removeContactDetails(text: string): string {
  return text
    .replace(EMAIL, " ")
    .replace(URL_WITH_SCHEME, " ")
    .replace(BARE_DOMAIN, " ")
    .replace(HANDLE, "$1 ")
    .replace(PHONE_CANDIDATE, (run) => (countDigits(run) >= PHONE_MIN_DIGITS ? " " : run));
}

function countDigits(text: string): number {
  return text.replace(/\D/g, "").length;
}

// ---------------------------------------------------------------------------
// The requester's name
// ---------------------------------------------------------------------------

/**
 * First names that are also everyday words. These are replaced only where written as a name
 * (capitalized or in capitals), so "they will call" survives a requester named Will.
 */
const NAMES_THAT_ARE_WORDS = new Set([
  "ace", "amber", "angel", "april", "art", "august", "autumn", "bill", "bob", "brook", "buck", "carol",
  "chance", "chase", "cliff", "crystal", "daisy", "dale", "dawn", "destiny", "doc", "don", "dot", "drew",
  "duke", "eve", "faith", "frank", "gene", "ginger", "glen", "grace", "guy", "harmony", "hazel", "heather",
  "holly", "honey", "hope", "hunter", "iris", "ivy", "jack", "jade", "joy", "june", "king", "kit", "lane",
  "lily", "major", "mark", "max", "may", "melody", "mercy", "misty", "nick", "olive", "pat", "patience",
  "pearl", "peg", "penny", "prince", "rain", "ray", "reed", "rich", "river", "rob", "rod", "rose", "royal",
  "ruby", "rusty", "sage", "sandy", "sky", "sterling", "storm", "sue", "summer", "sunny", "violet", "wade",
  "will",
]);

/** After these, the name is an object: "laughed with Alex" becomes "laughed with them". */
const PREPOSITIONS = new Set([
  "about", "after", "against", "around", "at", "before", "behind", "beside", "between", "by", "for", "from",
  "like", "near", "of", "on", "than", "to", "toward", "towards", "with", "without",
]);

/** "Alex was late" becomes "They were late", not "They was late". */
const VERB_AFTER_THEY: Record<string, string> = {
  is: "are",
  was: "were",
  has: "have",
  does: "do",
  "isn't": "aren't",
  "wasn't": "weren't",
  "hasn't": "haven't",
  "doesn't": "don't",
};

/** A one-letter name ("A", "J") can't be told apart from ordinary words, so it is never matched. */
const MIN_NAME_LETTERS = 2;

function letterCount(text: string): number {
  return text.replace(/[^\p{L}]/gu, "").length;
}

/**
 * The forms of the requester's name to look for, longest first: the whole name and, for a name of
 * several parts ("Mary Ann", "Jean-Luc"), each part of two or more letters.
 */
function nameVariants(firstName: string | null): string[] {
  const full = firstName ? normalizeText(firstName).trim().replace(/\s+/g, " ") : "";
  const parts = full.split(/[\s-]+/);
  return [...new Set([full, ...parts])]
    .filter((variant) => letterCount(variant) >= MIN_NAME_LETTERS)
    .sort((a, b) => b.length - a.length);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A name as a pattern in which each accented letter also matches its plain form ("Zoë" finds "Zoe"). */
function accentTolerant(name: string): string {
  return Array.from(name)
    .map((char) => {
      const plain = char.normalize("NFKD").replace(/\p{M}/gu, "");
      return plain && plain !== char ? `(?:${escapeRegExp(char)}|${escapeRegExp(plain)})` : escapeRegExp(char);
    })
    .join("");
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/**
 * Matches the name as a whole word, with an optional possessive ("Alex's", "James'") and, when it
 * isn't possessive, an optional verb straight after it (for agreement with "they").
 */
function namePattern(variant: string): RegExp {
  const caseless = !NAMES_THAT_ARE_WORDS.has(variant.toLowerCase());
  const name = caseless
    ? accentTolerant(variant)
    : [capitalize(variant.toLowerCase()), variant.toUpperCase()].map(escapeRegExp).join("|");
  const verbs = Object.keys(VERB_AFTER_THEY).map(escapeRegExp).join("|");
  return new RegExp(
    `(?<![\\p{L}\\p{N}])(${name})(?:(['’]s?)|(\\s+(?:${verbs})))?(?![\\p{L}\\p{N}])`,
    caseless ? "giu" : "gu",
  );
}

/** True when `offset` starts a sentence: only spaces before it, or ".", "!" or "?" and spaces. */
function startsSentence(text: string, offset: number): boolean {
  return /(?:^|[.!?])\s*$/u.test(text.slice(0, offset));
}

/** The word just before `offset`, lower-cased ("with" in "laughed with "). */
function previousWord(text: string, offset: number): string {
  return /([\p{L}']+)\s+$/u.exec(text.slice(0, offset))?.[1]?.toLowerCase() ?? "";
}

function pronounFor(text: string, offset: number, possessive: boolean): string {
  if (possessive) return "their";
  return PREPOSITIONS.has(previousWord(text, offset)) ? "them" : "they";
}

/** Replaces the requester's first name with "they", "them" or "their". */
function replaceRequesterName(text: string, firstName: string | null): string {
  let out = text;
  for (const variant of nameVariants(firstName)) {
    out = out.replace(
      namePattern(variant),
      (_match: string, _name: string, possessive: string | undefined, verb: string | undefined, offset: number, whole: string) => {
        const pronoun = pronounFor(whole, offset, possessive !== undefined);
        const agreed = verb ? `${pronoun} ${VERB_AFTER_THEY[verb.trim().toLowerCase().replace(/’/g, "'")] ?? verb.trim()}` : pronoun;
        return startsSentence(whole, offset) ? capitalize(agreed) : agreed;
      },
    );
  }
  return out;
}

/**
 * The requester's name as lower-case words without accents ("Zoë Ann" gives "zoe", "ann"), plus each
 * word with an "s" for a possessive whose apostrophe was stripped. For removing the name from
 * `other.*` labels, which are lower-case, so first names that are everyday words are left out.
 */
export function requesterNameWords(firstName: string | null): Set<string> {
  const words = new Set<string>();
  if (!firstName) return words;
  const folded = firstName.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  for (const word of folded.split(/[^a-z0-9]+/)) {
    if (word.length < 2 || NAMES_THAT_ARE_WORDS.has(word)) continue;
    words.add(word);
    words.add(`${word}s`);
  }
  return words;
}

// ---------------------------------------------------------------------------
// Other names, places and dates
// ---------------------------------------------------------------------------

/** Capitalized words that are not names: the responder's "I" forms and a few common abbreviations. */
const CAPITALIZED_NOT_NAMES = new Set(["I", "I'm", "I'd", "I've", "I'll", "OK", "TV", "AI"]);

/**
 * True when a word starts with a capital letter anywhere but the start of a sentence: in a neutral,
 * sentence-case paraphrase that is almost always a name, a place, a venue, a brand or a date ("Took
 * them to Joe's Diner", "on Friday"), none of which a paraphrase may hold. We can't tell which, or
 * remove just the right words, so the caller drops the whole paraphrase.
 */
function hasLikelyProperNoun(text: string): boolean {
  for (const match of text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'.-]*/gu)) {
    const word = match[0].replace(/[.'-]+$/u, "");
    if (!/^\p{Lu}/u.test(word) || CAPITALIZED_NOT_NAMES.has(word)) continue;
    if (!startsSentence(text, match.index)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Tidying and the word cap
// ---------------------------------------------------------------------------

/** Cleans up the gaps removals leave: doubled spaces, empty brackets, orphaned punctuation. */
function tidy(text: string): string {
  return text
    .replace(/\s+/gu, " ")
    .replace(/\(\s*\)|\[\s*\]|\{\s*\}/g, " ")
    .replace(/\s+([,.;:!?)\]}])/g, "$1")
    .replace(/([([{])\s+/g, "$1")
    .replace(/([,;:])(?:\s*[,;:])+/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim()
    .replace(/^[\s,.;:!?–—-]+/u, "")
    .replace(/[\s,;:–—-]+$/u, "")
    .trim();
}

function truncateWords(text: string, maxWords: number): string {
  const words = text.split(" ").filter(Boolean);
  if (words.length <= maxWords) return text;
  return words
    .slice(0, maxWords)
    .join(" ")
    .replace(/[\s,;:–—-]+$/u, "");
}
