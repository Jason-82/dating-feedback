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

/**
 * Ends the words before a match that is denied: "he never | hit me", "nothing about him | felt unsafe",
 * "he did not hurt or | threaten me". Only a few plain words may stand in between, so "he did not ask
 * and | grabbed me" still counts.
 */
const DENIED = new RegExp(
  String.raw`\b(?:${[
    String.raw`(?:not|never)(?: (?:ever|really|even|once|actually|at all|in any way|physically|sexually|be|been|being|get|got|feel|felt|make|made|makes|me|try|tried|trying|to|\w+ (?:or|nor)|once did i))*`,
    String.raw`(?:nothing|nobody|no one)(?: (?:about|with) (?:him|her|them|it))?(?: (?:was|is|has|had|felt|seemed|ever|even))*`,
    String.raw`(?:at no point|not once|never|never once) (?:did|have|was)|not say(?: that)?`,
    String.raw`(?:not|never) (?:do|did|does|tried|try) (?:anything|something|it|that)`,
    String.raw`not like (?:he|she|they)`,
  ].join("|")}) $`,
);

const LONG_AGO = new RegExp(
  String.raw`\b(?:in (?:college|high school|middle school|my (?:last|past|previous|old|first) (?:relationship|marriage))|back in (?:college|high school|the day|\d{4})|years ago|a long time ago|growing up|as a (?:kid|child|teen|teenager)|when i was (?:\d+|a (?:kid|child|teen|teenager)|little|young|younger|in (?:college|high school|middle school|school|my (?:teens|twenties|20s))))\b`,
);

/** Someone from before. The "he" of the rest of the story is likely them: "my ex got jealous a lot, he hit me". */
const FROM_BEFORE = String.raw`(?:my (?:\w+ ){0,2}?(?:ex|exes|husband|wife|boyfriend|girlfriend|dad|father|stepdad|stepfather|mum|mother|uncle|(?:last|previous|past) (?:relationship|marriage))|an ex|(?:the|a) (?:last|previous) (?:guy|man|woman|girl|person|one|date|match))`;
/** Other people around the date. "His friend grabbed me" is still harm on the date, so his friends aren't here. */
const BYSTANDER = String.raw`(?:${[
  String.raw`my (?:\w+ ){0,2}?(?:boss|manager|landlord|neighbou?r|coworker|colleague|friend|roommate|flatmate|sister|brother|cousin|aunt|son|daughter|kid|toddler|dog|cat|horse|client|patient|student)s?|my (?:family|parents|kids)`,
  String.raw`(?:his|her|their) (?:\w+ ){0,2}?(?:ex|dad|father|stepdad|mum|mother|parents|kids?|son|daughter|toddler|baby|nephew|niece|dog|puppy|cat|horse|parrot|grandma)`,
  String.raw`(?:a|an|some|another|one|this|that|the) (?:\w+ ){0,3}?(?:stranger|drunk|creep|waiter|waitress|server|bartender|bouncer|driver|cop|cyclist|customer|client|patient|student|random|dog|cat|goose|bird|other (?:guy|man|dude|woman|couple))|our \w+ ?driver`,
  String.raw`(?:a|some|another|one) (?:\w+ ){0,2}?(?:guy|man|dude|bloke|woman|lady|girl|kid|couple)|someone|people|kids`,
].join("|")})`;

/** Where the subject of a sentence, or of a part of it, can start. */
const CLAUSE_START = String.raw`(?:^|\b(?:because|when|while|since|after|before|but|and|so|that|where|until|then) )`;
/** "My ex used to yell and | hit me": the sentence began with someone else, and nobody has come in since. */
const BYSTANDER_IS_SUBJECT = new RegExp(
  String.raw`${CLAUSE_START}(?:(?!(?:i|we|he|she|they|you|at|of|to|with|for|from|about|on|by|near|past|like) )\w+ ){0,3}?${BYSTANDER}(?: (?!(?:i|we|he|she|they|him|her|them|date) )\w+)* $`,
);
/** "We were outside when some drunk guy | grabbed me". Not "he's a creep who | groped me": that's the date. */
const BYSTANDER_RIGHT_BEFORE = new RegExp(
  String.raw`(?<!\b(?:is|was|were|be|being|seems|seemed|became|such|with|saw|see|dated|dating|met) )\b${BYSTANDER}(?: (?:who|that|had|has|just|once|also|even|literally|actually|randomly|suddenly|used to|would|always|kept|started|tried to|came over and|came up and))* $`,
);
const FROM_BEFORE_IS_SUBJECT = new RegExp(String.raw`${CLAUSE_START}(?:(?!(?:i|we|he|she|they|you|at|of|to|with|for|from|about|on|by|like) )\w+ ){0,3}?${FROM_BEFORE}\b`);
const BY_SOMEONE_ELSE = new RegExp(String.raw`^(?: \w+){0,3} by (?:${FROM_BEFORE}|${BYSTANDER})\b(?! i (?:met|matched|went|dated))`);

/** One match, with the rest of its sentence on both sides, the sentence before it and the one after. */
interface Statement {
  previous: string;
  before: string;
  matched: string;
  after: string;
  next: string;
}

function statementAt(text: string, match: RegExpExecArray): Statement {
  const start = match.index;
  const end = start + match[0].length;
  const from = text.lastIndexOf(" . ", start) + 3;
  const to = text.indexOf(" . ", end);
  const nextTo = text.indexOf(" . ", to + 3);
  return {
    previous: from > 3 ? text.slice(text.lastIndexOf(" . ", from - 4) + 3, from - 3) : "",
    before: text.slice(from, start),
    matched: match[0],
    after: text.slice(end, to),
    next: nextTo > to ? text.slice(to + 3, nextTo) : "",
  };
}

function isAboutSomeoneElse({ previous, before, matched, after }: Statement): boolean {
  // "People saw | him hitting me" and "in front of people | and shoved me": the match itself says who did it.
  if (/^(?:him|her) /.test(matched)) return false;
  const namesTheDoer = /^(?:he|she|they|and|then) /.test(matched);
  return (
    BYSTANDER_IS_SUBJECT.test(before) ||
    (!namesTheDoer && BYSTANDER_RIGHT_BEFORE.test(before)) ||
    BY_SOMEONE_ELSE.test(after) ||
    FROM_BEFORE_IS_SUBJECT.test(before) ||
    FROM_BEFORE_IS_SUBJECT.test(previous)
  );
}

/** The match, 8 words before it and 12 after: what makes it harmless has to be close, not anywhere in a long answer. */
function closeBy({ before, matched, after }: Statement): string {
  return `${/(?:\S+ ){0,8}$/.exec(before)![0]}${matched}${/^(?: \S+){0,12}/.exec(after)![0]}`;
}

function isHarmless(rule: ScreenRule, statement: Statement): boolean {
  if (!rule.unless) return false;
  // What someone was scared of is often in the sentence next to it: "We did a haunted house. I was scared the whole time."
  if (rule.group === "unsafe" && (rule.unless.test(statement.previous) || rule.unless.test(statement.next))) return true;
  return rule.unless.test(closeBy(statement));
}

/** "He never hit me" is denied. "He never hit me until last night" isn't. */
function isDenied({ before, after }: Statement): boolean {
  return DENIED.test(before) && !/^ (?:until|before)\b/.test(after);
}

function applies(rule: ScreenRule, text: string, isAct: boolean): boolean {
  for (const match of text.matchAll(rule.pattern)) {
    const statement = statementAt(text, match);
    if (isDenied(statement) || isHarmless(rule, statement)) continue;
    if (rule.group !== "minor" && LONG_AGO.test(statement.before + statement.after)) continue;
    if (isAct && isAboutSomeoneElse(statement)) continue;
    return true;
  }
  return false;
}

/** Screens one responder answer. Deterministic: the same text always gives the same verdict. */
export function screenAnswer(answer: string): ScreenResult {
  const text = plainWords(answer);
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
