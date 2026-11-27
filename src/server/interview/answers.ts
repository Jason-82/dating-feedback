/**
 * Deterministic readings of a responder's answer that the server acts on itself, so they never
 * depend on the model:
 * - end commands: typing "done" ends the chat at any point (core rule 7);
 * - "I don't know"-style answers: after a follow-up, the topic closes and the chat moves on
 *   (spec: AI interviewer > Behavior rules);
 * - vague answers, which the scripted fake interviewer uses to decide on a follow-up.
 *
 * These functions only read text. Nothing here is stored or logged.
 */

/**
 * Folds what phone keyboards vary: case, compatibility characters, curly quotes, zero-width
 * characters and runs of whitespace. Shared with the keyword safety screen.
 */
export function normalizeAnswer(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[​-‍⁠﻿]/g, "")
    .replace(/[‘’‛′ʼ]/g, "'")
    .replace(/[“”‟″]/g, '"')
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// End commands
// ---------------------------------------------------------------------------

/** The whole message must be one of these (spec: "done" ends it; the brief adds the synonyms). */
const END_COMMANDS = new Set(["done", "stop", "end", "quit", "i'm done", "im done", "that's all", "thats all"]);
const TRAILING_PUNCTUATION = /[\s.!?,;:…]+$/u;
/** The opening says "Type 'done' anytime to stop", so some people type the quotes too. */
const WRAPPING_QUOTES = /^["'`]+|["'`]+$/g;

/** True when the whole message is an end command, ignoring case, trailing punctuation and quotes. */
export function isEndCommand(text: string): boolean {
  const core = normalizeAnswer(text)
    .replace(TRAILING_PUNCTUATION, "")
    .replace(WRAPPING_QUOTES, "")
    .replace(TRAILING_PUNCTUATION, "")
    .trim();
  return END_COMMANDS.has(core);
}

// ---------------------------------------------------------------------------
// "I don't know"
// ---------------------------------------------------------------------------

/** Words of an answer with punctuation dropped and apostrophes removed ("don't" becomes "dont"). */
function plainWords(text: string): string[] {
  return normalizeAnswer(text)
    .replace(/'/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(" ")
    .filter(Boolean);
}

/** Words people wrap around "I don't know" without adding anything ("honestly, idk tbh"). */
const FILLER_WORDS = new Set([
  "um", "umm", "uh", "uhh", "erm", "hmm", "hmmm", "hm", "eh", "meh", "oh", "ah", "well", "so", "honestly",
  "truly", "sorry", "tbh", "lol", "haha", "ha", "ok", "okay", "yeah", "yea", "ya", "like", "just", "actually",
]);

/** Whole answers (fillers aside) that mean "I can't say more". Apostrophes are already removed. */
const DONT_KNOW_ANSWERS = new Set([
  "idk", "idek", "dunno", "i dunno", "i dont know", "dont know", "i do not know", "i dont really know",
  "dont really know", "i really dont know", "not sure", "im not sure", "i am not sure", "not really sure",
  "im not really sure", "unsure", "no idea", "i have no idea", "no idea really", "no clue", "i have no clue",
  "not a clue", "cant say", "i cant say", "cant really say", "hard to say", "its hard to say", "hard to explain",
  "its hard to explain", "i cant explain", "cant explain", "cant explain it", "cant remember", "i cant remember",
  "dont remember", "i dont remember", "dont recall", "i dont recall", "cant recall", "i cant recall",
  "cant think of anything", "i cant think of anything", "nothing comes to mind", "not that i can think of",
  "not that i know of", "nothing specific", "nothing in particular", "nothing", "nothing really", "not really",
  "no", "nope", "nah", "pass", "i pass", "skip", "no comment", "rather not say", "id rather not say",
  "prefer not to say", "id prefer not to say", "beats me", "who knows", "cant put my finger on it",
  "i cant put my finger on it", "no thoughts",
]);

/** Openers that make a short answer an "I don't know" even with a few more words ("not sure, sorry it was a while ago"). */
const DONT_KNOW_OPENERS = [
  "idk", "dunno", "i dunno", "i dont know", "dont know", "i dont really know", "not sure", "im not sure",
  "not really sure", "no idea", "no clue", "cant say", "hard to say", "hard to explain", "cant remember",
  "i cant remember", "dont remember", "i dont remember", "cant think of", "i cant think of",
  "nothing comes to mind", "cant put my finger on",
].map((phrase) => phrase.split(" "));

/** Beyond this many words an answer that opens with "I don't know" is treated as content. */
const DONT_KNOW_MAX_WORDS = 8;

function stripFillers(words: string[]): string[] {
  let start = 0;
  let end = words.length;
  while (start < end && FILLER_WORDS.has(words[start]!)) start += 1;
  while (end > start && FILLER_WORDS.has(words[end - 1]!)) end -= 1;
  return words.slice(start, end);
}

function startsWithWords(words: string[], prefix: string[]): boolean {
  return prefix.length <= words.length && prefix.every((word, i) => words[i] === word);
}

/**
 * True for answers like "idk", "Honestly, not sure" or "I don't know, it was a while ago". Errs on
 * the side of yes: misreading an answer as "I don't know" only means no further follow-up on that
 * topic, which can never pressure anyone.
 */
export function isDontKnowAnswer(text: string): boolean {
  const words = plainWords(text);
  if (words.length === 0) return false;
  if (DONT_KNOW_ANSWERS.has(words.join(" "))) return true;
  const core = stripFillers(words);
  if (DONT_KNOW_ANSWERS.has(core.join(" "))) return true;
  return words.length <= DONT_KNOW_MAX_WORDS && DONT_KNOW_OPENERS.some((opener) => startsWithWords(core, opener));
}

// ---------------------------------------------------------------------------
// Vague answers (the fake interviewer's follow-up trigger)
// ---------------------------------------------------------------------------

/** The spec's examples of answers that name no behavior, moment or example, with the other pronouns. */
const VAGUE_PHRASES = ["no chemistry", "not my type", "didnt click", "he was fine", "she was fine", "they were fine", "it was fine", "no spark"];
const VAGUE_UNDER_WORDS = 5;
/** Long answers that merely mention "no chemistry" usually go on to say something specific. */
const VAGUE_PHRASE_MAX_WORDS = 12;

/** True for short answers and for the spec's vague examples ("no chemistry", "just didn't click"). */
export function isVagueAnswer(text: string): boolean {
  const words = plainWords(text);
  if (words.length < VAGUE_UNDER_WORDS) return true;
  if (words.length > VAGUE_PHRASE_MAX_WORDS) return false;
  const joined = ` ${words.join(" ")} `;
  return VAGUE_PHRASES.some((phrase) => joined.includes(` ${phrase} `));
}
