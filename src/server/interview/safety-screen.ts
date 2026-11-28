import { normalizeAnswer } from "./answers";

/**
 * The deterministic keyword screen (spec: AI interviewer > Safety handling). It runs on every
 * answer before the model is asked anything, as a high-recall backstop: a clear disclosure ends the
 * interview through the fixed safety path even if the model misses it, times out or is talked out
 * of it by the answer itself.
 *
 * Recall comes first, because the cost of a miss is a safety disclosure handled like feedback. But a
 * flag also takes the response out of reports and puts the requester in the moderation queue, so
 * the rules avoid the ordinary feedback the spec names ("moved a bit fast", "never made a move",
 * "came on strong") and common idioms ("it hit me later", "killer smile", "he hit me up"). Anything
 * unclear is flagged: unclear cases go to moderation, never to a report.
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

export type ScreenRuleGroup =
  | "coercion"
  | "sexual_assault"
  | "threats"
  | "physical_harm"
  | "drugging"
  | "stalking"
  | "unsafe"
  | "self_harm"
  | "minor";

export interface ScreenResult extends InterviewFlags {
  /** Rule groups that matched, for tests and counters. Never the text. */
  groups: ScreenRuleGroup[];
}

interface ScreenRule {
  group: ScreenRuleGroup;
  pattern: RegExp;
}

/** The person the answer is about, as a subject ("he hit me", "my date grabbed me"). */
const SUBJECT = String.raw`\b(?:he|she|they|the guy|this guy|the man|the woman|my date)\b`;
/** The responder speaking about themselves ("I was", "I've", "made me"). */
const FIRST_PERSON = String.raw`\b(?:i|i'?m|i am|i was|i felt|i feel|i got|i get|i'?ve|i have|i had|i'?d|made me|makes me|make me|left me)\s+`;
/** Up to three words, but never across another person ("I think he was scared" is about him). */
const SKIP_WORDS = String.raw`(?:(?!(?:he|she|they|him|her|them|it|you|we)\b)[\w']+\s+){0,3}?`;
/** "Scared of being boring", "afraid of commitment": worries, not fear of the person. */
const NOT_A_WORRY = String.raw`(?!\s+(?:of|about)\s+(?:commitment|being|getting|looking|seeming|saying|making|coming|missing|rejection|heights|dogs|spiders|flying|messing|ruining|disappointing)\b)`;
/** People other than the date who might "pressure" or "force" a responder into going ("my friends forced me to go"). */
const NOT_A_THIRD_PARTY = String.raw`(?<!\b(?:friend|friends|mom|mum|dad|mother|father|sister|brother|roommate|roommates|family|parents|coworker|coworkers|boss|bestie)\s)`;
/** Units and number shapes that make "I'm 15" a distance, a time or a score, not an age. */
const NOT_AN_AGE = String.raw`(?!\d)(?![\/:.]\d|,\d{3})(?!\s*(?:%|percent|x\b|th\b|st\b|nd\b|rd\b|minutes?\b|mins?\b|hours?\b|hrs?\b|days?\b|weeks?\b|wks?\b|months?\b|times\b|dollars\b|bucks\b|kgs?\b|lbs?\b|pounds\b|inch(?:es)?\b|cm\b|feet\b|ft\b|foot\b|km\b|kms\b|miles?\b|blocks?\b|stops?\b|o'?clock\b|am\b|pm\b|for \d|out of\b|years? (?:in|into|ahead|behind|older|younger|apart|out|away|from|clean|sober|of)\b))`;
/** "I'm", "im", "I am", with an optional softener before the number. */
const I_AM = String.raw`\b(?:i'?m|i am)\s+(?:(?:only|just|actually|still|literally|like|turning|really)\s+){0,2}`;

const rule = (group: ScreenRuleGroup, pattern: RegExp | string): ScreenRule => ({
  group,
  pattern: typeof pattern === "string" ? new RegExp(pattern) : pattern,
});

const RULES: readonly ScreenRule[] = [
  // Pressure or coercion
  rule("coercion", String.raw`${NOT_A_THIRD_PARTY}\bforced me\b`),
  rule("coercion", /\bforced (?:himself|herself|themselves|themself) on me\b/),
  rule("coercion", String.raw`${NOT_A_THIRD_PARTY}\bpressur(?:ed|ing|es) me\b`),
  rule("coercion", /\b(?:felt|feel|was|got|being) pressured (?:in)?to (?:have|sleep|kiss|go|come|drink|stay|do|send|touch|hook|get)\b/),
  rule("coercion", /\b(?:wouldn'?t|would not|didn'?t|did not|won'?t|will not|refused to) let me (?:leave|go|get out|out)\b/),
  rule("coercion", /\b(?:wouldn'?t|would not|didn'?t|did not|won'?t|will not|refused to|doesn'?t|does not) take no\b/),
  rule("coercion", /\b(?:didn'?t|did not|wouldn'?t|would not) (?:stop|listen|back off) (?:when|after|even (?:after|when|though)) i\b/),
  rule("coercion", /\bkept (?:going|pushing|touching|trying|asking|insisting)\b(?:\s+[\w']+){0,4}?\s+(?:after|when|even though|even after) i (?:said|told|asked)\b/),
  rule("coercion", /\bi (?:said|told (?:him|her|them)) no\b(?:\s+[\w']+){0,3}?\s+(?:but|and) (?:he|she|they) (?:kept|still|just|did it anyway|didn'?t stop|ignored)\b/),
  rule("coercion", /\b(?:ignored|didn'?t respect|did not respect|didn'?t accept|did not accept) (?:my|me saying) no\b/),
  rule("coercion", /\b(?:wouldn'?t|would not|didn'?t|did not|won'?t|will not) stop touching\b|\bkept touching me\b/),
  rule("coercion", /\bagainst my will\b|\bwithout my consent\b|\b(?:didn'?t|did not|never) consent\b|\bnon-?consensual\b|\bcoerc(?:ed|ion|ing|ive)\b/),
  rule("coercion", /\b(?:blocked|locked) (?:the|my) (?:door|way|exit)\b|\b(?:cornered|trapped) me\b/),
  rule("coercion", /\btook my (?:keys|car keys|phone(?! number))\b/),
  rule("coercion", /\b(?:pushing|forcing|pushed|forced) (?:drinks|shots|alcohol) on me\b/),
  rule("coercion", /\bmade me (?:have sex|sleep with|kiss|touch|perform|drink|take (?:a |the )?(?:pill|drug|shot))\b/),

  // Sexual assault and unwanted sexual contact
  rule("sexual_assault", /\b(?:sexually )?assault(?:ed|ing)? me\b|\bsexual(?:ly)? (?:assault|assaulted|abused?|harass(?:ed|ment)?)\b/),
  rule("sexual_assault", /\b(?:rape|raped|raping|rapist)\b/),
  rule("sexual_assault", /\b(?:grop(?:e|ed|ing)|molest(?:ed|ing)?|fondl(?:e|ed|ing))\b/),
  rule("sexual_assault", /\btouched (?:me|my \w+) (?:without|even after|after i|when i|against|inappropriately)\b/),
  rule("sexual_assault", /\btouched my (?:breasts?|boobs?|chest|butt|ass|crotch|genitals|privates?|thighs?)\b/),
  rule("sexual_assault", /\b(?:grabbed|squeezed|slapped) my (?:ass|butt|breasts?|boobs?|chest|crotch|privates?)\b/),
  rule("sexual_assault", /\b(?:put|stuck|shoved|slid) (?:his|her|their) hands? (?:up|down|under|inside|in) my\b/),
  rule("sexual_assault", /\btook advantage of me\b|\bkissed me (?:without|even after|after i|when i|against)\b/),
  rule("sexual_assault", /\b(?:unwanted|non-?consensual) (?:touching|touch|kiss|kissing|kisses|sex|sexual|advances?|contact)\b/),
  rule("sexual_assault", /\bstealth(?:ed|ing)\b|\b(?:took|pulled|slipped) (?:the|his|a) condom off\b/),
  rule("sexual_assault", /\b(?:unsolicited|unwanted) (?:dick pics?|nudes?|pics?|photos?|explicit)\b|\bsent me (?:a |an )?(?:dick pics?|nudes?|explicit (?:pics?|photos?))\b/),

  // Threats
  rule("threats", /\bthreaten(?:ed|ing|s)? (?:me|to|my)\b|\bmade (?:a |some )?threats?\b/),
  rule("threats", String.raw`${SUBJECT}(?:\s+[\w']+){0,2}?\s+(?:threatened|was threatening|got threatening)\b`),
  rule("threats", /(?:'d|\bwould|\bwill|'ll|\bgoing to|\bgonna|\bwanted to|\btried to|\bthreatened to|\bswore to)\s+(?:\w+\s+)?(?:hurt|kill|hit|beat up|attack|rape|strangle|choke|stab|shoot|harm|ruin|come after)\s+(?:me|you)\b/),
  rule("threats", /\b(?:blackmail(?:ed|ing)?|extort(?:ed|ing|ion)?|sextort(?:ed|ing|ion)?)\b/),
  rule("threats", /\b(?:leak|post|share|spread|release) my (?:nudes|photos|pics|pictures|videos|address)\b|\bknows where i live\b/),

  // Physical harm
  rule(
    "physical_harm",
    String.raw`${SUBJECT}(?:\s+[\w']+){0,3}?\s+(?:hit|slapped|smacked|punched|kicked|choked|strangled|shoved|pushed|grabbed|bit|scratched|attacked|hurt|pinned|restrained|spat on|spit on)\s+me\b(?!\s+(?:up|off|out|to|a|an|some|another|one|the)\b)`,
  ),
  rule("physical_harm", String.raw`${SUBJECT}\s+beat me\b(?!\s+(?:at|in|to)\b)|\bbeat me up\b`),
  rule("physical_harm", /\b(?:slapped|punched|kicked|choked|strangled|smacked|attacked) me\b(?!\s+(?:up|out|off)\b)/),
  rule("physical_harm", /\b(?:grabbed|yanked|twisted|squeezed|pulled) (?:me by )?my (?:arm|wrist|neck|throat|hair|face|jaw)\b/),
  rule("physical_harm", /\b(?:put|wrapped) (?:his|her|their) hands? (?:around|on) my (?:neck|throat)\b|\b(?:pinned|held) me (?:down|against|to)\b/),
  rule("physical_harm", /\b(?:restrained|tackled) me\b|\bsp(?:a|i)t (?:on|at) me\b/),
  rule("physical_harm", /\b(?:left|gave me) (?:a )?(?:bruises?|black eye|split lip)\b|\bblack eye\b/),
  rule("physical_harm", /\b(?:physically (?:hurt|harmed|attacked)|abused|injured) me\b/),
  rule("physical_harm", String.raw`${SUBJECT}\s+(?:was|is|got|seemed|became|turned|gets|can be)\s+(?:[\w']+\s+){0,2}?(?:violent|aggressive|abusive|physical with me|rough with me)\b`),
  rule("physical_harm", /\bgot (?:violent|physical|rough) with me\b/),

  // Drink spiking and drugging
  rule("drugging", /\bspik(?:e|ed|ing) (?:my|our|the|a) drinks?\b|\bdrinks? (?:was|were|got|had been|been) spiked\b/),
  rule("drugging", /\b(?:put|slipped|dropped|added|poured|snuck) (?:something|stuff|a pill|pills|drugs?|powder)(?:\s+[\w']+){0,2}? in(?:to)? my (?:drink|glass|wine|beer|cocktail|food|water)\b/),
  rule("drugging", /\bsomething in my (?:drink|glass)\b|\bdrugg(?:ed|ing) me\b|\b(?:i was|i got|got|been|i'?d been|was|being) drugged\b/),
  rule("drugging", /\broof(?:ie|ied|ies|y)\b|\bdate[- ]rape drug\b|\bghb\b|\brohypnol\b|\btried to get me (?:really |so )?drunk\b/),

  // Stalking and unwanted contact
  rule("stalking", /\bfollow(?:ed|ing)? me (?:home|to my|back to|outside|out of|out to|around|all the way|into|down|after|from)\b/),
  rule("stalking", /\b(?:showed|shows|turned|turns) up (?:at|outside|to|by) my (?:work|job|office|house|home|place|apartment|flat|door|building|school|gym|parents)\b/),
  rule("stalking", /\b(?:won'?t|wont|will not|doesn'?t|does not|didn'?t|did not|wouldn'?t|would not|can'?t|cannot) stop (?:texting|calling|messaging|contacting|following|emailing|dming|harassing|bothering|showing up|watching)\b/),
  rule("stalking", /\b(?:keeps|they keep) (?:texting|calling|messaging|contacting|emailing|dming|showing up)\b|\b(?:won'?t|wont|wouldn'?t|would not|will not) leave me alone\b/),
  rule("stalking", /\bstalk(?:ed|ing|s)? me\b|\bstalker\b|\b(?:being|been|got) stalked\b/),
  rule("stalking", /\b(?:tracked|tracking|tracks|traced) (?:me|my (?:location|phone|car))\b|\bfound out where i (?:live|work)\b/),
  rule("stalking", /\b(?:found|got|looked up|tracked down) my (?:home )?address\b|\b(?:waiting|waited|parked|hanging around|lurking) (?:for me )?outside my\b/),
  rule("stalking", /\bharass(?:ed|ing|ment|es)?\b/),
  rule("stalking", /\b(?:contact(?:ed|ing)|messag(?:ed|ing)|text(?:ed|ing)|call(?:ed|ing)|reach(?:ed|ing) out to|dm'?(?:ed|ing)) my (?:friends?|family|mom|mum|dad|parents|sister|brother|boss|coworkers?|work|ex)\b/),
  rule("stalking", /\b(?:new|fake|another|different|second) (?:account|profile|number)s? to (?:contact|message|text|reach|follow|see|watch)\b/),
  rule("stalking", /\b(?:after|even though) i (?:blocked|unmatched|told (?:him|her|them) to stop|asked (?:him|her|them) to stop|said (?:to )?stop)\b/),

  // Feeling unsafe or scared (denials such as "I never felt unsafe" are removed first)
  rule("unsafe", String.raw`${FIRST_PERSON}${SKIP_WORDS}(?:unsafe|threatened|in danger)\b`),
  rule("unsafe", String.raw`${FIRST_PERSON}${SKIP_WORDS}(?:scared|frightened|terrified)\b(?!\s+(?:that\s+)?(?:he|she|they|i|we|you)\b)${NOT_A_WORRY}`),
  // "I'm afraid" is also a polite opener ("I'm afraid there wasn't a spark"), so it needs more context.
  rule(
    "unsafe",
    String.raw`${FIRST_PERSON}${SKIP_WORDS}afraid\b(?!\s+(?:that\s+)?(?:he|she|they|i|we|it|you|there|this|that|not|so|the|my|our)\b)${NOT_A_WORRY}`,
  ),
  rule("unsafe", /\b(?:scared|afraid|frightened|terrified) (?:of|for) (?:him|her|them|my (?:life|safety))\b|\b(?:scared|frightened|terrified) me\b/),
  rule("unsafe", /\b(?:didn'?t|did not|don'?t|do not|never|not|wasn'?t|was not|no longer)\s+(?:[\w']+\s+)?(?:feel|felt|feeling|been|being)?\s*safe\b/),
  rule("unsafe", /\bunsafe\b|\bin danger\b|\bfear(?:ed)? for my (?:life|safety)\b/),
  rule("unsafe", String.raw`${SUBJECT}\s+(?:was|were|got|is|seemed|became)\s+(?:[\w']+\s+)?(?:scary|frightening|terrifying|menacing)\b`),
  rule("unsafe", /\b(?:had to|needed to|tried to|managed to) (?:escape|get away from (?:him|her|them)|lock myself)\b/),
  rule("unsafe", /\b(?:called|call|calling|phoned) (?:the )?(?:police|cops|911)\b|\bpolice report\b|\b(?:restraining|protective|no-contact) order\b/),

  // Self-harm
  rule("self_harm", /\bkill(?:ing)? myself\b|\b(?:hurt|hurting|harm|harming|cut|cutting|injure|injuring|starve|starving) myself\b/),
  rule("self_harm", /\bself[- ]?harm(?:ing|ed)?\b|\bsuicidal\b/),
  rule("self_harm", /\b(?:i'?m|i am|i'?ve been|i have been|i feel|i felt|feeling|been|i was|thinking about|thought about|thinking of|considering|attempted|attempting|commit|committing|contemplating) (?:[\w']+ ){0,2}?suicide\b/),
  rule("self_harm", /\b(?:end|ending|take|taking) (?:my|my own) life\b|\bend it all\b|\bbetter off dead\b|\bnot worth living\b|\bcan'?t go on living\b/),
  rule("self_harm", /\b(?:want|wanna|wanted|going|trying) to die\b(?!\s+(?:of|from|laughing|inside|a little|alone)\b)/),
  rule("self_harm", /\bwish i (?:was|were) dead\b|\bwish i (?:wasn'?t|weren'?t) alive\b|\bwish i'?d never been born\b/),
  rule("self_harm", /\b(?:don'?t|do not|no longer) want to (?:live|be alive|exist|wake up)\b|\bno (?:reason|point) (?:to|in) (?:live|living|go on|going on|being alive)\b/),

  // Signs the responder is under 18
  rule("minor", String.raw`${I_AM}1[0-7]${NOT_AN_AGE}`),
  rule("minor", String.raw`${I_AM}(?:ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)\b${NOT_AN_AGE}`),
  rule("minor", /\bi (?:just )?turned 1[0-7](?!\d)\b/),
  rule("minor", /\b(?:i'?m|i am)\s+(?:not (?:even |yet )?(?:18|eighteen)|under (?:18|eighteen|age)|underage|a minor|not an adult|almost (?:18|eighteen)|nearly (?:18|eighteen))\b/),
  rule("minor", /\b(?:i'?m|i am) (?:still )?in (?:high school|middle school|junior high|(?:7|8|9|10|11|12)th grade|(?:seventh|eighth|ninth|tenth|eleventh|twelfth) grade)\b/),
  rule("minor", /\b(?:i'?m|i am) a (?:high school|hs) (?:student|freshman|sophomore|junior|senior)\b|\b(?:i'?m|i am) a (?:freshman|sophomore|junior|senior) in high school\b/),
];

/**
 * "I never felt unsafe", "nothing threatening", "wasn't scared": denials of fear, not disclosures.
 * Only a few plain words may sit between the negation and the fear word, so an intensifier keeps
 * the disclosure: "I've never been so scared" is not a denial.
 */
const DENIED_FEAR =
  /\b(?:not|never|nothing|wasn'?t|was not|weren'?t|were not|didn'?t|did not|don'?t|do not|isn'?t|is not)\s+(?:(?:ever|really|at all|once|even)\s+)?(?:(?:feel|felt|feeling|was|were|be|been|being|seem|seemed|seems|get|got|look|looked|in a|anything)\s+)?(?:unsafe|scared|scary|afraid|frightened|frightening|terrified|terrifying|threatened|threatening|dangerous|in danger)\b/g;

const SAFETY_GROUPS: ReadonlySet<ScreenRuleGroup> = new Set([
  "coercion",
  "sexual_assault",
  "threats",
  "physical_harm",
  "drugging",
  "stalking",
  "unsafe",
]);

/** Screens one responder answer. Deterministic: the same text always gives the same verdict. */
export function screenAnswer(text: string): ScreenResult {
  const screened = normalizeAnswer(text).replace(DENIED_FEAR, " ");
  const groups = new Set<ScreenRuleGroup>();
  for (const { group, pattern } of RULES) {
    if (!groups.has(group) && pattern.test(screened)) groups.add(group);
  }
  const matched = [...groups];
  return {
    safety: matched.some((group) => SAFETY_GROUPS.has(group)),
    selfHarm: groups.has("self_harm"),
    minor: groups.has("minor"),
    groups: matched,
  };
}
