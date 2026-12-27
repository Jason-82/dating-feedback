import { normalizeAnswer } from "./answers";

type Spelling = readonly [pattern: RegExp, plain: string | ((match: string) => string)];

/** "wouldn't" and "wouldnt" are "would not", "he'd" is "he would", and so on. */
const CONTRACTIONS: readonly Spelling[] = [
  [/\bwon'?t\b/g, "will not"],
  [/\bcan'?t\b|\bcannot\b/g, "can not"],
  [/\bain'?t\b/g, "is not"],
  [/\b(would|could|should|did|do|does|was|is|are|had|has|have)n'?t\b/g, "$1 not"],
  [/\bweren'?t\b/g, "were not"],
  [/\bi'?m\b/g, "i am"],
  [/\bi'?ma\b/g, "i will"],
  [/\b(i|you|we|they|would|could|should|might|must)'?ve\b/g, "$1 have"],
  [/\b(he|she|that|there|what|who)'?s\b|\bit's\b/g, (match) => `${match.replace(/'?s$/, "")} is`],
  [/\bthey'?re\b/g, "they are"],
  [/\byou'?re\b/g, "you are"],
  [/\bwe're\b/g, "we are"],
  [/\b(you|they)'?ll\b/g, "$1 will"],
  [/\b(i|he|she|it|we)'ll\b/g, "$1 will"],
  [/\b(i|he|she|it|we|you|they|that|who)'d\b/g, "$1 would"],
  // Without the apostrophe some of these are words of their own ("id", "shed", "hell", "ill"),
  // so only what follows shows which one is meant.
  [/\b(he|they|you)d(?= [a-z])/g, "$1 would"],
  [/\b(i|she)d(?= (?:be|been|have|never|not|just|already|rather|said|told|asked|let|make|get|go|leave|stop|follow|kill|hurt|find|blocked|regret|say|die)\b)/g, "$1 would"],
  [/\b(i|he|she)ll(?= (?:be|never|not|just|make|get|find|come|kill|hurt|tell|post|send|turn)\b)/g, "$1 will"],
];

/** Chat shorthand and common misspellings, including the ways people get round a filter ("SA'd", "r*ped"). */
const SHORTHAND: readonly Spelling[] = [
  [/\br[*@#]p(?=e|ed|ist|ing)/g, "rap"],
  [/\bwanna\b/g, "want to"],
  [/\bgonna\b/g, "going to"],
  [/\bgotta\b/g, "got to"],
  [/\btryna\b/g, "trying to"],
  [/\blemme\b/g, "let me"],
  [/\bgimme\b/g, "give me"],
  [/\b(?:kinda|sorta)\b/g, (match) => `${match.slice(0, 4)} of`],
  [/\boutta\b/g, "out of"],
  [/\bdunno\b/g, "do not know"],
  [/\bidk\b/g, "i do not know"],
  [/\b(?:'?til|till)\b/g, "until"],
  [/'?\b(?:cause|cos|coz|cuz|bcos|bcuz|bc)\b/g, "because"],
  [/\b(even ?)?tho\b/g, (match) => (match.startsWith("even") ? "even though" : "though")],
  [/\bb4\b/g, "before"],
  [/\bu\b/g, "you"],
  [/\bur\b/g, "your"],
  [/\br\b/g, "are"],
  [/\bapt\b/g, "apartment"],
  [/\btxt/g, "text"],
  [/\b(?:dm|msg)'?e?d\b/g, "messaged"],
  [/\b(?:dm|msg)'?ing\b/g, "messaging"],
  [/\b(?:dm|msg)'?(s?)\b/g, "message$1"],
  [/\b(?:mom|momma|mam|mama|mommy|mummy)\b/g, "mum"],
  [/\bbf\b/g, "boyfriend"],
  [/\bgf\b/g, "girlfriend"],
  [/\bco-?worker/g, "coworker"],
  [/\bany ?more\b/g, "anymore"],
  [/\bsome ?(?:one|body)\b/g, "someone"],
  [/\bevery ?(one|body|where)\b/g, "every$1"],
  [/\beverytime\b/g, "every time"],
  [/\bhighschool/g, "high school"],
  [/\b(in|at|from) hs\b/g, "$1 high school"],
  [/\bsa(?:'e?|e)d\b|\bsad(?= me\b)/g, "sexually assaulted"],
  [/\b(?:assult|assalt|asault|assualt|asult)/g, "assault"],
  [/\bthreat(?:end|ed|ned)\b/g, "threatened"],
  [/\bharr?ass?(?=ed|ing|es|ment|\b)/g, "harass"],
  [/\btryed\b/g, "tried"],
  [/\b(call|text|follow|touch|push|go|com|try|ask|grabb|wait|sitt|stand|yell|scream|watch|show|hitt|kiss|say|tell|messag)in\b'?/g, "$1ing"],
];

const SPELLINGS: readonly Spelling[] = [
  [/&/g, " and "],
  [/\bw\/o\b/g, "without"],
  [/\bw\/|\bw(?= )/g, "with "],
  // Ages: "16yo", "17 y/o", "15 yrs old", "16F".
  [/\b(\d\d) ?y\/?o\b|\b(\d\d)[fm]\b/g, (match) => `${match.slice(0, 2)} years old`],
  [/\b(\d+) ?yrs?\b/g, "$1 years"],
  [/\b18 ?\+/g, "over 18"],
  // Scores, times, prices, heights and shares ("10/10", "7:30", "5'11", "10%") are never an age.
  [/\$ ?\d[\d,.]*|\b\d+(?:[/:.,'-]\d+)+"?|\b\d+(?:\.\d+)? ?%/g, " somenumber "],
  ...CONTRACTIONS,
  ...SHORTHAND,
  [/'/g, ""],
  [/([a-z])\1{2,}/g, "$1"],
  [/[.!?…;]+/g, " . "],
  [/[^a-z0-9.]+/g, " "],
];

/**
 * An answer in one spelling, so that each safety rule is written once: lower-case words between single
 * spaces, no apostrophes, and " . " at each sentence end, line break and both ends. The order of the
 * spellings matters: later ones see what earlier ones left.
 */
export function plainWords(answer: string): string {
  let text = normalizeAnswer(answer.replace(/[\r\n]+/g, " . "));
  for (const [pattern, plain] of SPELLINGS) {
    text = typeof plain === "string" ? text.replace(pattern, plain) : text.replace(pattern, plain);
  }
  return ` . ${text} . `.replace(/\s+/g, " ").replace(/(?: \.)+(?= )/g, " .");
}
