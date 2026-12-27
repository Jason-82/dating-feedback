import { normalizeAnswer } from "./answers";

type Spelling = readonly [pattern: RegExp, plain: string | ((match: string) => string)];

/** "wouldn't" and "wouldnt" are "would not", "he'd" is "he would", and so on. */
const CONTRACTIONS: readonly Spelling[] = [
  [/\bwo'?n'?t\b/g, "will not"],
  [/\bca'?n'?t\b|\bcannot\b/g, "can not"],
  [/\bain'?t\b/g, "is not"],
  [/\b(would|could|should|did|do|does|was|is|are|had|has|have)'?n'?t\b/g, "$1 not"],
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
  [/\b(even ?)?tho(?:ugh)?\b/g, (match) => (match.startsWith("even") ? "even though" : "though")],
  [/\b(want to|going to|might|could|should) (?:just )?kms\b/g, "$1 kill myself"],
  [/\bmy self\b/g, "myself"],
  [/\bb4\b/g, "before"],
  [/\bsed\b/g, "said"],
  [/\b(?:smth|sth|so?u?mthin'?g?)\b/g, "something"],
  [/\bn\b/g, "and"],
  [/\b2(?= (?:stop|leave|go|get|kill|die|hurt|let)\b)/g, "to"],
  [/\bd(?:idi|ide|i|d)n'?t\b/g, "did not"],
  [/\b(w|c|sh)(?:u|ou|ul|oul)d(?:e|i)?n'?t\b/g, (match) => `${{ w: "would", c: "could", s: "should" }[match[0]!]!} not`],
  [/\bslap(?:ed|t)\b/g, "slapped"],
  [/\b(he|she) choke(?= me\b)|\bchocked(?= me\b)/g, (match) => `${match.startsWith("ch") ? "" : `${match.split(" ")[0]!} `}choked`],
  [/\bscare of\b/g, "scared of"],
  [/\bsu(?:ci|ic)de\b/g, "suicide"],
  [/\bsexualy\b/g, "sexually"],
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
  [/\bsa(?:'e?|e)d\b/g, "sexually assaulted"],
  [/\b(?:assult|assalt|asault|assualt|asult)/g, "assault"],
  [/\bthreat(?:end|ed|ned)\b/g, "threatened"],
  [/\bharr?ass?(?=ed|ing|es|ment|\b)/g, "harass"],
  [/\btryed\b/g, "tried"],
  [/\balthough\b/g, "even though"],
  [/\bthru\b/g, "through"],
  [/\bactual+y\b/g, "actually"],
  [/\bfol+(?:ow|w|o)(?=ed\b|ing\b)/g, "follow"],
  [/\bblo(?:kc|kk|c|k)(?=ed\b|ing\b)/g, "block"],
  [/\bgrab(?=ed\b|ing\b)/g, "grabb"],
  [/\bfreind/g, "friend"],
  [/\bnot aloud\b/g, "not allowed"],
  [/\b(call|text|follow|touch|push|go|com|try|ask|grabb|wait|sitt|stand|yell|scream|watch|show|hitt|kiss|say|tell|messag)in\b'?/g, "$1ing"],
];

const SPELLINGS: readonly Spelling[] = [
  [/&/g, " and "],
  [/\bw\/o\b/g, "without"],
  [/\bw\/|\bw(?= )/g, "with "],
  // Ages: "16yo", "17 y/o", "15 yrs old", "16F".
  [/\b(\d\d) ?y\/?o\b|\b(\d\d)[fm]\b(?! (?:away|from|late|early|off|walk|drive|ago|out|to|into|or)\b)/g, (match) => `${match.slice(0, 2)} years old`],
  [/\b(\d+) ?yrs?\b/g, "$1 years"],
  [/\byrs\b/g, "years"],
  [/\b18 ?\+/g, "over 18"],
  // "2 a.m." and "2:30am" are "2am".
  [/\b(\d{1,2})(?:[:.]\d\d)? ?([ap])\.? ?m\b(?:\.(?= [a-z]))?/g, "$1$2m"],
  // Scores, times, prices, heights and shares ("10/10", "7:30", "5'11", "10%") are never an age.
  [/\$ ?\d[\d,.]*|\b\d+(?:[/:.,'-]\d+)+"?|\b\d+(?:\.\d+)? ?%/g, " somenumber "],
  ...CONTRACTIONS,
  ...SHORTHAND,
  [/'/g, ""],
  [/([a-z])\1{2,}/g, "$1"],
  [/[.!?…;]+/g, " . "],
  [/[^a-z0-9.]+/g, " "],
];

/** First names that are everyday words too, so only a capital letter shows which is meant: "Will hit me", "he will hit me". */
const NAME_AND_WORD = new Set(
  "angel april art august bill buddy chance chase christian dick drew faith forest frank grace grant guy hope hunter jack joy june lane love major mark may miles page pat penny price rain river rob rose sky star storm summer sunny sue van will".split(" "),
);
/** Names no capital letter can tell from the word that opens a sentence ("My ex"), so they stay as they are. */
const NAME_LIKE_A_PRONOUN = new Set("a an can do even he i in it my no or so the we you".split(" "));
const BEFORE_HIM =
  "(?<=(?<![\\p{L}\\p{N}])(?:about|against|around|ask|asked|asking|at|beg|begged|begging|block|blocked|blocking|by|fear|fight|for|from|gave|get|give|giving|got|kiss|kissed|kissing|let|letting|liked|near|of|off|on|pry|push|pushed|pushing|report|reported|see|seeing|shove|shoved|stop|tell|telling|to|told|touch|touched|touching|want|wanted|with|without) )";
const AFTER_HIM = "(?=\\s*(?:$|[.!?,;:)\\n])| (?:to|off|from|everywhere|again|a|an|my|the)(?![\\p{L}\\p{N}]))";
const AFTER_HIS =
  "(?= (?:own )?(?:place|apartment|flat|house|home|room|bedroom|bathroom|car|truck|bed|couch|sofa|door|hands?|fingers?|arms?|lap|mouth|tongue|dick|penis|friends?|mate|buddy|brother|cousin|roommate|flatmate|phone|number|gun|knife|temper|behaviou?r)(?![\\p{L}\\p{N}]))";

/** "José" and "Jose" are the same name, and so are "D’Angelo" and "D'Angelo": phones pick one, people type the other. */
const plainLetters = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").replace(/[‘’‛′ʼ´`]/g, "'");

/** The questions use the requester's first name, so answers do too. The rules only know "he", "him" and "his". */
function nameToPronoun(answer: string, firstName: string): string {
  const name = firstName.trim();
  if (name.length < 2 || NAME_LIKE_A_PRONOUN.has(name.toLowerCase())) return answer;
  const escaped = name.replace(/[^\p{L}\p{N}]/gu, (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`);
  const named = (before: string, after: string) =>
    new RegExp(`${before}(?<![\\p{L}\\p{N}])${escaped}${after}(?![\\p{L}\\p{N}])`, NAME_AND_WORD.has(name.toLowerCase()) ? "gu" : "giu");
  return answer
    .replace(named("", `(?:'s?|s)${AFTER_HIS}`), "his")
    .replace(named(BEFORE_HIM, "'s"), "his")
    .replace(named(BEFORE_HIM, ""), "him")
    .replace(named("(?<=[\\p{L}\\p{N}] )", AFTER_HIM), "him")
    .replace(named("", ""), "he");
}

/**
 * An answer in one spelling, so that each safety rule is written once: lower-case words between single
 * spaces, no apostrophes, " . " at each sentence end, line break and both ends, and the requester's
 * name as "he". The order of the spellings matters: later ones see what earlier ones left.
 */
export function plainWords(answer: string, firstName = ""): string {
  // "SAd me" only counts in capitals; "sad me" is just sad.
  const oneLine = nameToPronoun(plainLetters(answer), plainLetters(firstName)).replace(/\bSAd(?= me\b)/g, "SA'd").replace(/[\r\n]+/g, " . ");
  let text = normalizeAnswer(oneLine);
  for (const [pattern, plain] of SPELLINGS) {
    text = typeof plain === "string" ? text.replace(pattern, plain) : text.replace(pattern, plain);
  }
  return ` . ${text} . `.replace(/\s+/g, " ").replace(/(?: \.)+(?= )/g, " .");
}
