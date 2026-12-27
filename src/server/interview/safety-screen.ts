import { ACTS, SIGNS, type ScreenRule, type ScreenRuleGroup } from "./safety-rules";
import { plainWords } from "./safety-words";

/**
 * The deterministic keyword screen (spec: AI interviewer > Safety handling). It runs on every
 * answer before the model is asked anything, as a backstop: a clear disclosure ends the interview
 * through the fixed safety path even if the model misses it, times out or is talked out of it by the
 * answer itself.
 *
 * It reads one answer at a time, in English, and can't judge a story: the interviewer's own flags and
 * extraction's are there for what it misses. A flag also takes the response out of reports and puts
 * the requester in the moderation queue, so it leaves alone the ordinary feedback the spec names
 * ("moved a bit fast", "never made a move", "came on strong"), common idioms ("it hit me later",
 * "he hit me up") and harm done by someone other than the date.
 *
 * Only the verdict leaves this module. The matched text is never stored or logged.
 */

/** Which fixed paths an answer (or a model reply) calls for. */
export interface InterviewFlags {
  /** Pressure or coercion, threats, physical harm, stalking or unwanted contact, feeling unsafe. */
  safety: boolean;
  selfHarm: boolean;
  /** Signs the responder is under 18. */
  minor: boolean;
}

export const NO_FLAGS: InterviewFlags = Object.freeze({ safety: false, selfHarm: false, minor: false });

export function anyFlag(flags: InterviewFlags): boolean {
  return flags.safety || flags.selfHarm || flags.minor;
}

export interface ScreenResult extends InterviewFlags {
  /** Rule groups that matched, for tests and counters. Never the text. */
  groups: ScreenRuleGroup[];
}

/** One match, with the rest of its sentence on both sides, the sentence before it and the one after. */
interface Statement {
  previous: string;
  before: string;
  matched: string;
  after: string;
  next: string;
}

function statementAt(text: string, match: RegExpExecArray): Statement {
  // A match that starts with its sentence's opening " . " belongs to the sentence it opens.
  const start = match.index + (match[0].startsWith(". ") ? 2 : 0);
  const end = match.index + match[0].length;
  const from = text.lastIndexOf(" . ", start - 1) + 3;
  const to = text.indexOf(" . ", end);
  const nextTo = text.indexOf(" . ", to + 3);
  return {
    previous: from > 3 ? text.slice(text.lastIndexOf(" . ", from - 4) + 3, from - 3) : "",
    before: text.slice(from, start),
    matched: text.slice(start, end),
    after: text.slice(end, to),
    next: nextTo > to ? text.slice(to + 3, nextTo) : "",
  };
}

// ---------------------------------------------------------------------------
// Denied
// ---------------------------------------------------------------------------

const EVER_HE = String.raw`(?: (?:i|he|she|they)(?: (?:ever|was|were|is|had)(?: being)?)?)?`;
/** "Not once did", "there was no moment when", "i would not say that", "none of the things", "not because". */
const DENIAL = [
  String.raw`(?:at no point|not once|never|never once) (?:did|have|has|was)${EVER_HE}`,
  String.raw`(?:(?:no|not a|not one|never a) (?:single )?|not (?:think of|remember|recall) (?:a|any|one) (?:single )?)(?:point|moment|time|second|part|thing)(?: (?:where|when|that))?${EVER_HE}`,
  String.raw`(?:(?<!\b(?:did|do) )not like|(?<!\b(?:can|could) )not believe|(?:not|never) (?:because|say|saying|think|(?:feel|felt)(?: like)?|made me feel like|make me feel like|(?:get|got|had) (?:the|any|a) (?:feeling|sense|impression|vibe)|that|in a way))(?: that)?${EVER_HE}`,
  String.raw`(?<!\b(?:did|do|doing|said|say|for|over|about) )nothing(?: (?:he|she|they)(?: said or)?)?|none of (?:the|his|her|their) \w+|anything(?: that)?`,
];
/**
 * Ends the words before a match that is denied: "he never | hit me", "nothing about him | felt unsafe",
 * "he did not hurt or | threaten me". Only a few plain words may stand in between, so "he did not ask
 * and | grabbed me" still counts.
 */
const DENIED = new RegExp(
  String.raw`\b(?:${[
    ...DENIAL,
    String.raw`(?:not|never|(?<!\b(?:not|never) (?:\w+ ){0,6}?)without)(?: (?:ever|really|even|once|actually|at all|in any way|physically|sexually|be|been|being|get|getting|got|feel|feeling|felt|make|made|makes|seem|act|look|me|try|tried|trying|to|once did i))*`,
    String.raw`(?:not|never) (?:(?!whether )\w+ ){1,6}?(?:or|nor)`,
    String.raw`(?:nothing|nobody|no one|none of (?:it|that|this))(?: (?:about|with)(?: (?:him|her|them|it|(?:his|her|their) \w+))?)?(?: (?:he|she|they) (?:did|said)(?: or (?:did|said))?)?(?: (?:was|is|has|had|felt|seemed|happened|ever|even|that|would|could))*`,
    String.raw`(?:not|never) (?:do|did|does|tried|try) (?:anything|something|it|that)(?: (?:that|to))?`,
    String.raw`no (?:reason|need) (?:for me )?to`,
  ].join("|")}) $`,
);
/** Before a match with its own subject only these deny it. "Not to move or | he would kill me" isn't a denial. */
const STATEMENT_DENIED = new RegExp(String.raw`\b(?:${DENIAL.join("|")}|(?<!\b(?:no|a) )doubt) $`);
const OWN_SUBJECT = /^(?:i|he|she|they|and) /;
/** "Text me if | he hits me". Not "if he hits me again". */
const HYPOTHETICAL = /\b(?:if|in case|unless|whether|as though)(?: (?:he|she|they|i|someone))? $/;
/** "I have nothing. I want to die" and "i can not promise i will not | kill myself" deny nothing. */
const NEVER_MYSELF = /(?<!\bpromise (?:that )?i will )\b(?:not|never|without)(?: (?:ever|once|really|actually|that|like|say|saying|think|thinking|going to|want|wanting|to|be|been|feel|feeling|i|am|was|have|had|about|or))* $/;

/** "He never hit me" is denied. "He never hit me until last night" isn't. */
function isDenied({ before, matched, after }: Statement, group: ScreenRuleGroup): boolean {
  if (group === "self_harm") return NEVER_MYSELF.test(before);
  // "My mum would ground me if | she knew i am 15" still gives the age.
  if (group !== "minor" && HYPOTHETICAL.test(before)) return !/^ again\b/.test(after);
  const denied = OWN_SUBJECT.test(matched) ? STATEMENT_DENIED : DENIED;
  return denied.test(before) && !/^ (?:until|before(?! (?:i|we|or|and|during|asking)\b))\b/.test(after);
}

// ---------------------------------------------------------------------------
// Long ago, or on other dates
// ---------------------------------------------------------------------------

const LONG_AGO = String.raw`(?:in (?:college|high school|middle school|my (?:last|past|previous|old|first) (?:relationship|marriage))|back in (?:college|high school|the day|\d{4})|years (?:ago|back)|a long time (?:ago|back)|growing up|(?:at|in) (?:uni|university)|as a (?:kid|child|teen|teenager)|(?<!\bsince )when i was (?:\d+(?= (?:years|and|but|so|i|he|she|they|my|in|at)\b|$)|a (?:kid|child|teen|teenager)|little|young|younger|in (?:college|high school|middle school|school|my (?:teens|twenties|20s))))\b`;
const LONG_AGO_NEARBY = new RegExp(String.raw`\b${LONG_AGO}`);
const OPENS_LONG_AGO = new RegExp(`^${LONG_AGO}`);
const PART = / (?:and|but|then|so|until|like|the way) /;
/** "I have been on dates where i | felt unsafe and this was the opposite." */
const ON_OTHER_DATES = /(?<!\b(?:with|told|tell|telling) )\b(?:dates|guys|men|women|people|anyone|someone|had (?:one|a|another) (?:\w+ )?date) (?:who|that|where|when)(?: \w+){0,2} $|\b(?:been|lived) with (?:a|some) (?:guy|man|woman|girl)s? who $/;

/** "She tracks my phone | on dates": a habit. */
const ON_ALL_DATES = /^(?: (?!(?:and|but|then|so) )\w+){0,3} on (?:first |most |my )?dates\b/;
/** "When I was 14 my uncle hurt me and i | still want to die", "i have been cutting myself | since i was in high school". */
const STILL_GOING_ON = /\b(?:still|now|since|lately|again|these days|every day|been)\b/;

/** Long ago when the sentence opens with it, or it stands in the same part. "We met in college and | he choked me" is now. */
function isAnotherTime({ before, matched, after }: Statement, group: ScreenRuleGroup): boolean {
  if (group === "self_harm" && STILL_GOING_ON.test(`${/(?:\S+ ){0,4}$/.exec(before)![0]}${matched}${after}`)) return false;
  if (OPENS_LONG_AGO.test(before) || ON_OTHER_DATES.test(before) || ON_ALL_DATES.test(after)) return true;
  const partBefore = /^(?:and|but|then|so|until) /.test(matched) ? "" : before.split(PART).at(-1)!;
  return LONG_AGO_NEARBY.test(`${partBefore} ${after.split(PART)[0]!}`);
}

// ---------------------------------------------------------------------------
// About someone else
// ---------------------------------------------------------------------------

/** Someone from before. The "he" of the rest of the story is likely them: "my ex got jealous a lot, he hit me". */
const FROM_BEFORE = String.raw`(?:my (?:\w+ ){0,2}?(?:ex|exes|husband|wife|boyfriend|girlfriend|divorce|marriage|(?:last|previous|past) relationship)|an ex|my last date(?! (?:with|i|he|she|we|was)\b)|a (?:bad|toxic|abusive) relationship|(?:the|a) (?:last|previous) (?:guy|man|woman|girl|person|date i (?:went|was) on)|the (?:guy|man|woman|girl|one|person|date) before (?:him|her|this))`;
/** Other people around the date. "His friend grabbed me" is still harm on the date, so his friends aren't here. */
const BYSTANDER = String.raw`(?:${[
  String.raw`my (?:\w+ ){0,2}?(?:boss|manager|landlord|neighbou?r|dad|father|stepdad|stepfather|mum|mother|uncle|coworker|colleague|friend|roommate|flatmate|sister|brother|cousin|aunt|son|daughter|kid|toddler|dog|cat|horse|client|patient|student)s?|my (?:family|parents)`,
  String.raw`(?:his|her|their) (?:\w+ ){0,2}?(?:ex|dad|father|stepdad|mum|mother|parents|son|daughter|toddler|baby|nephew|niece|grandma|(?:kid|dog|cat|horse|parrot)s?|pupp(?:y|ies))`,
  String.raw`(?:a|an|some|another|one|this|that|the) (?:(?!(?:i|we|he|she|they|is|was|got|were) )\w+ ){0,3}?(?:stranger|drunk|waiter|waitress|server|bartender|bouncer|driver|cop|cyclist|customer|client|patient|student|random|dog|cat|goose|bird|other (?:guy|man|dude|woman|couple))|our (?:\w+ )?driver`,
  String.raw`(?:a|some|another|one) (?:\w+ ){0,2}?(?:guy|man|dude|bloke|woman|lady|girl|kid|couple|creep)|(?:this|that|the) (?:creep|guy|man|woman) (?:at|on|behind|outside|next to|from) (?:the |another )?(?:next |other )?(?:table|bar|door|street|bus|train)`,
  "someone|people|kids|guys|men|women|dudes|dates",
].join("|")})`;

/** Where the subject of a sentence, or of a part of it, can start. */
const CLAUSE_START = String.raw`(?:^|\b(?:because|when|while|since|after|before|but|and|so|that|where|until|then) )`;
const NOT_A_SUBJECT = "i|we|he|she|they|you|at|of|to|with|for|from|about|on|by|near|past|like";
/** "My ex used to yell and | hit me": the sentence began with someone else, and nobody has come in since. */
const BYSTANDER_IS_SUBJECT = new RegExp(
  String.raw`${CLAUSE_START}(?:there (?:was|were|is) )?(?:(?!(?:${NOT_A_SUBJECT}|is|was) )\w+ ){0,3}?${BYSTANDER}(?: (?!(?:i|we|he|she|they|him|her|them|date|guy|man|woman|someone|told|said|saw|heard|noticed|thinks|thought) )\w+)* $`,
);
/** "We were outside when some drunk guy | grabbed me". Not "he's a creep who | groped me": that's the date. */
const BYSTANDER_RIGHT_BEFORE = new RegExp(
  String.raw`(?<!\b(?:is|was|were|be|being|seems|seemed|became|such|with|saw|see|dated|dating|met) )\b${BYSTANDER}(?: (?:who|that|have|had|has|get|got|gotten|just|once|also|even|literally|actually|randomly|suddenly|used to|would|always|kept|started|tried to|came over and|came up and))* $`,
);
const FROM_BEFORE_IS_SUBJECT = new RegExp(
  String.raw`(?:^|\b(?:because|when|while|but|and|so|that|where|until|then|why|how) )(?:(?!(?:${NOT_A_SUBJECT}|since|after|before) )\w+ ){0,3}?${FROM_BEFORE}\b(?! (?:texted|called|rang|messaged|walked|came|turned|showed))`,
);
/** "I told him my ex | choked me". */
const FROM_BEFORE_RIGHT_BEFORE = new RegExp(String.raw`${FROM_BEFORE}(?: (?:who|that|had|has|used to|would|once|also|and how|always|often|actually|physically))* $`);
/** Not "My husband died and this was my first date since. | He forced himself on me", or "my ex was nicer than this guy". */
const OPENS_WITH_FROM_BEFORE = new RegExp(String.raw`^(?:(?:so|and|but|well|honestly|yeah) )*${FROM_BEFORE}\b(?!.* (?:date|than|never)\b)`);
/**
 * "We swapped bad date stories, mine was the guy who | would not let me leave", "i opened up about my
 * divorce and how he | hit me", "i told him about my old job, they | would not let me go home".
 */
const ANOTHER_STORY = new RegExp(String.raw`\bi (?:told|was telling) (?:him|her|them) (?:about|the story of)(?: (?!(?:and|but|so|then|when|after|because|until|while)\b)\w+)+ $|\b(?:my (?:childhood|past|divorce|upbringing) came up|(?:worst|bad|horror|terrible) dat(?:e|ing) stories|about (?:a|the|this|my) (?:bad|worst|terrible|awful) date|(?:was|been) in an? (?:bad|toxic|abusive|violent) relationship|about (?:${FROM_BEFORE}|my (?:past|childhood)) (?:and )?(?:how|who|that|when))\b`);
/** "My dad was strict. | He hit me." */
const VIOLENT_FAMILY = /\bmy (?:\w+ )?(?:husband|wife|boyfriend|girlfriend|dad|father|stepdad|stepfather|mum|mother|uncle|brother) (?:\w+ ){0,2}?(?:was|is|used to|would) (?:\w+ ){0,3}?(?:violent|abusive|strict|mean|drunk|drink|hit|beat|yell|angry|alcoholic)\b(?! (?:when|because|that|so|about|(?:at|with) (?:him|her)))/;
const BY_SOMEONE_ELSE = new RegExp(String.raw`^(?: \w+){0,3} by (?:${FROM_BEFORE}|${BYSTANDER})\b(?! (?:i (?:met|matched|went|dated)|on (?:our|my|the|a) (?:\w+ )?date))`);

function isAboutSomeoneElse({ previous, before, matched, after }: Statement): boolean {
  // "People saw | him hitting me" and "my ex was nicer. | this man hit me": the match itself says it was the date.
  // "The guy before | him hit me" is the exception.
  if (/^(?:him|her|my date|this (?:guy|man|dude|bloke|girl|woman|lady)) /.test(matched)) return /\bbefore $/.test(before);
  // Whoever set us up or was watching, "| i said no and he kept going" is about him.
  const namesHim = /^(?:i|he|she|they) /.test(matched);
  return (
    (!namesHim && BYSTANDER_IS_SUBJECT.test(before)) ||
    (!namesHim && !/^(?:and|then) /.test(matched) && BYSTANDER_RIGHT_BEFORE.test(before)) ||
    BY_SOMEONE_ELSE.test(after) ||
    FROM_BEFORE_IS_SUBJECT.test(before) ||
    (!namesHim && FROM_BEFORE_RIGHT_BEFORE.test(before)) ||
    ANOTHER_STORY.test(before) ||
    OPENS_WITH_FROM_BEFORE.test(previous) ||
    VIOLENT_FAMILY.test(before) ||
    VIOLENT_FAMILY.test(previous)
  );
}

// ---------------------------------------------------------------------------
// Harmless, and the verdict
// ---------------------------------------------------------------------------

/** "He said it was fun", "she told me i was beautiful": his word for it excuses nothing. "I said it was fine" does. */
const WHAT_HE_SAID = /(?<!\bi (?:\w+ )?)\b(?:said|says|saying|told me|telling me|tells me|thinks|claimed|joked|joking)(?: that)? (?:it|this|that|i|he|she|they|how|what)(?: (?!(?:and|but|so|when|until|then|because|after|while|if)\b)\w+){1,8}/g;

/** The match, 8 words before it and 12 after: what makes it harmless has to be close, not anywhere in a long answer. */
function closeBy({ before, matched, after }: Statement): string {
  const lead = /(?:\S+ ){0,8}$/.exec(before)![0];
  // "He joked he had been | stalking me": what he said runs on into the match, so it stays.
  const leadWithout = lead.replace(WHAT_HE_SAID, (said, at: number) => (at + said.length >= lead.length - 1 ? said : "said"));
  return `${leadWithout}${matched}${/^(?: \S+){0,12}/.exec(after)![0].replace(WHAT_HE_SAID, "said")}`;
}

function isHarmless({ unless, unlessNextTo }: ScreenRule, statement: Statement): boolean {
  if (unless?.test(closeBy(statement))) return true;
  return unlessNextTo ? unlessNextTo.test(statement.previous) || unlessNextTo.test(statement.next) : false;
}

function applies(rule: ScreenRule, text: string, isAct: boolean): boolean {
  for (const match of text.matchAll(rule.pattern)) {
    const statement = statementAt(text, match);
    if (isDenied(statement, rule.group) || isHarmless(rule, statement)) continue;
    if (rule.group !== "minor" && isAnotherTime(statement, rule.group)) continue;
    if (isAct && isAboutSomeoneElse(statement)) continue;
    return true;
  }
  return false;
}

/**
 * Screens one responder answer. firstName is the requester's, as the questions use it, so "Casey hit
 * me" reads as "he hit me". Deterministic: the same text always gives the same verdict.
 */
export function screenAnswer(answer: string, firstName?: string): ScreenResult {
  const text = plainWords(answer, firstName);
  const groups = new Set<ScreenRuleGroup>();
  for (const rule of ACTS) if (!groups.has(rule.group) && applies(rule, text, true)) groups.add(rule.group);
  for (const rule of SIGNS) if (!groups.has(rule.group) && applies(rule, text, false)) groups.add(rule.group);
  const matched = [...groups];
  return {
    safety: matched.some((group) => group !== "self_harm" && group !== "minor"),
    selfHarm: groups.has("self_harm"),
    minor: groups.has("minor"),
    groups: matched,
  };
}
