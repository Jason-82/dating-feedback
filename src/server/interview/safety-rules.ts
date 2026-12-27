/**
 * The phrases behind the keyword safety screen (safety-screen.ts), over answers that safety-words.ts
 * has put into one spelling ("he would not let me leave", " . " at each sentence end).
 *
 * Plain statements only: "he hit me", "i said no and he kept going". The AI reads every answer too,
 * and it weighs whatever can be read two ways. A wrong match here ends someone's chat, keeps their
 * answers out of reports and puts an innocent person in front of a moderator, so a phrase belongs in
 * this file only if hardly anyone would write it about a harmless date. When in doubt, leave it out;
 * when a phrase has a harmless reading too, say what has to follow it ("scared of her and", not
 * "scared of her cat") before listing what excuses it.
 * "Kept texting me", "kept touching my arm" and "came on too strong" stay out for another reason:
 * they are ordinary feedback, with lines of their own in the report (src/lib/taxonomy.ts).
 *
 * The screen itself drops a match that is denied ("he never hit me"), about another time, or about someone else.
 */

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

export interface ScreenRule {
  group: ScreenRuleGroup;
  pattern: RegExp;
  /** Words in the same sentence, close to the match, that make it harmless. */
  unless?: RegExp;
  /** The same in the sentence before or after: "We did a haunted house. I was scared the whole time." */
  unlessNextTo?: RegExp;
}

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

const any = (phrases: readonly string[]) => `(?:${phrases.join("|")})`;
const WORD_END = "(?![a-z0-9])";
const wholeWords = (phrases: readonly string[], flags = "") => new RegExp(`(?<![a-z0-9])${any(phrases)}${WORD_END}`, flags);
const rule = (
  group: ScreenRuleGroup,
  phrases: readonly string[],
  unless: readonly string[] = [],
  unlessNextTo: readonly string[] = [],
): ScreenRule => ({
  group,
  pattern: wholeWords(phrases, "g"),
  ...(unless.length ? { unless: wholeWords(unless) } : {}),
  ...(unlessNextTo.length ? { unlessNextTo: wholeWords(unlessNextTo) } : {}),
});

/** Any word but the ones that turn a statement round. */
const WORD = "(?!(?:not|never|nobody|nothing|neither|hardly) )[a-z0-9]+ ";
/** Up to n words of the same sentence. */
const near = (n: number) => `(?:${WORD}){0,${n}}?`;
/** Up to n words of the same part of a sentence: not past a "but". */
const nearNoBut = (n: number) => `(?:(?!but )${WORD}){0,${n}}?`;
/** Up to n words, on into the next sentence if need be. */
const gap = (n: number) => `(?:${WORD}|\\. ){0,${n}}?`;
/** When or where it happened, and other words that can follow any statement: "he hit me last night", "he hit me honestly". */
const WHEN_WHERE = any([
  "last (?:night|week|weekend|month|time)|yesterday|(?:that|this) (?:night|evening|day|time)|on (?:our|the|that) (?:[a-z]+ )?date|on (?:the|our|my) (?:way|walk|drive|ride) (?:home|back|there)|(?:on )?(?:mon|tues|wednes|thurs|fri|satur|sun)day",
  "(?:in|outside|at) (?:his|her|their|my|the) (?:car|truck|place|house|apartment|flat|room|bed|bar|club|restaurant|hotel|street|parking lot|car park|end)|right there|by the end(?: of (?:it|(?:the|our) (?:night|evening|date)))?|more than once|for no reason|out of nowhere",
  "honestly|seriously|literally|tbh|ngl|please|now|today|tonight|lately|recently|unfortunately|sadly|repeatedly|constantly|i am (?:not (?:joking|kidding|exaggerating)|serious|(?:so |really )?(?:scared|terrified))",
]);
/** What comes next is one of these, when or where it happened, or the end of the sentence. */
const then = (words: string) => `(?= (?:\\.|(?:${words}|${WHEN_WHERE})${WORD_END}))`;
/** What comes next is none of these. */
const notThen = (words: string) => `(?! (?:${words})${WORD_END})`;
/** How a sentence goes on once a statement is complete. */
const ONWARD = "and|but|or|so|until|even|though|after|when|while|because|anyway|again|at all|he|she|they|i|like|then|which";

const HE = "(?:he|she|they)";
const HIM = "(?:him|her|them)";
const HIS = "(?:his|her|their)";
const SELF = "(?:himself|herself|themselves|themself)";
/** "I", then up to 3 words that don't bring in someone else or make it a might-have-been. */
const I = "i (?:(?!(?:he|she|they|it|we|you|not|never|(?:would|should|could|might) have) )[a-z]+ ){0,3}?";
const ADVERBS = "(?:(?:just|still|then|already|like|actually|literally|also|even|once|suddenly|basically|would|is|was|has|had|been|started|kept|keeps|almost|nearly|physically|straight up) ){0,3}?";
/** Who did it: "he", "my date", or "and" and "then" after one of them. Not "jet lag" or "the sun", which hit people too. */
const HE_DID = `${any([
  "he|she|they|him|them|you|who|\\.|(?<=\\b(?:saw|watched|heard|caught) )her",
  "my date|dude|(?:the|this|that) (?:guy|man|dude|bloke|girl|woman|lady)|(?:his|her) (?:friend|mate|buddy|brother|cousin|roommate|flatmate)",
  "(?<=\\b(?:he|she|they|him|date|guy|man|woman|girl) (?:[a-z0-9]+ ){1,12}?)(?:and|then)",
])} ${ADVERBS}`;
const SCARED = "(?:scared|afraid|terrified|frightened|petrified)";
const CLOTHES = "(?:clothes|top|shirt|blouse|skirt|dress|bra|pants|trousers|jeans|shorts|leggings|tights|underwear|panties|knickers)";
const UNDRESS_ME = `(?:tak(?:e|ing) (?:off my ${CLOTHES}|my ${CLOTHES} off)|get my ${CLOTHES} off)`;

// ---------------------------------------------------------------------------
// What makes the same words harmless
// ---------------------------------------------------------------------------

const NOT_NEGATED = "(?<!\\b(?:not|never|no|without|hardly) (?:[a-z]+ ){0,2}?)";
/** A game, a sport or an accident. "He said he was joking" is no excuse. */
const PLAYING = [
  `${NOT_NEGATED}(?<!\\b(?:said|says|saying|claimed|pretended|told me|like) (?:[a-z]+ ){0,3}?)(?:accident|accidentally|by mistake|playful|playfully|joking|jokingly|as a joke)`,
  "in (?:his|her) sleep|(?:he|she|we|(?:when|because|as|before) i) (?:slipped|tripped)(?! (?:his|her|a|something|me|my) )|ball|frisbee|(?:pillow|snowball|water balloon|food) fight",
  "bumper cars|dodgeball|paintball|laser (?:tag|quest)|sparring|wrestl\\w*|boxing|judo|karate|jiu ?jitsu|bjj|kickboxing|self defense|martial arts|mosh pit",
  "skating|skiing|sledding|surfing|bowling|golf|trampoline|(?:play(?:s|ed|ing)?|during|doing|did|in|at) (?:[a-z]+ )?(?:yoga|hockey|soccer|football|basketball|volleyball|rugby|tennis|pool|darts)",
  "ping pong|chess|poker|scrabble|monopoly|mario kart|call of duty|fifa|(?:video|board|card) games?|(?:spin|gym|dance) class",
];
/** They laughed about it, and nothing followed. "I laughed nervously" and "we laughed and then he hit me" don't count. */
const LAUGHED = "(?:i|we) (?:(?!(?:nervously|awkwardly) )[a-z]+ ){0,3}?(?:laughed|laughing|giggling|cracked up)(?! (?:it off|nervously|awkwardly|because i (?:did|was)|(?:[a-z0-9]+ ){0,5}?(?:then|but|until|suddenly|and (?:he|she))))|(?:with|from) laughter|crying laughing|tears laughing";
/** Touch that was wanted. */
const WELCOME = [
  `${NOT_NEGATED}(?:loved|liked|enjoyed|wanted) (?:it|that)`,
  `${NOT_NEGATED}(?:it|which|that) (?:was|is|felt) (?:(?!(?:not|never) )[a-z]+ ){0,2}?(?:hot|sexy|amazing|great|perfect|romantic|electric|nice|fun|cute|sweet|incredible|lovely)(?! (?:[a-z]+ )?(?:until|but|at first|then|and then))`,
  `${NOT_NEGATED}(?:into it|so hot|swoon|tender|melted)|(?:no|zero) complaints|did not mind|mak\\w* love|slow danc\\w*|i (?:kissed|touched|grabbed) (?:(?:him|her|them) back|his|hers)`,
  `(?:while|when|as) we (?:were )?(?:kissing|kissed|dancing|making out)(?! ${near(3)}(?:hated|disgust\\w*|did not))|${LAUGHED}`,
];
/** Touch that only came too early, which is ordinary feedback. */
const TOO_FAST = ["(?:too|bit|little|way) (?:fast|soon|quick|quickly|early|forward)|a (?:bit|little) (?:too )?much|not ready yet"];
/** A film, a ride or an animal: scary, whoever the date was. */
const SCARY_THING = "(?<!\\bafter (?:the|a) )(?:movies?|films?)(?! (?:and (?:then|after)|then|after|was over|ended|finished))|horror|haunted|ghosts?|clowns?|jump scare|scary (?:part|bit|scene)s?|spiders?|snakes?|wasps?|bees?|cats?|dogs?|exam|interview|surgery";
const RISKY_THING = "\\w*coasters?|rides?(?! (?:home|back))|climb\\w*|heights|escape room|skydiv\\w*|zip ?lin\\w*|ferris wheel|motorcycle|motorbike|tandem|scooter|karts?|storm|turbulence|flying|plane|boat|driver|(?:his|her|bad|fast|reckless) driving|(?:he|she) (?:drove|drives)(?! (?:me|us|home|off|away|drunk))";
/** Scared of a feeling, or happily. */
const HAPPILY_SCARED = `feelings|falling (?:for|in)|commit\\w*|love|excited|boring|(?:was|so much) fun(?! (?:until|but))`;
/** A place or its people felt unsafe, not the date. */
const A_PLACE = "area|neighbou?rhood|part of town|subway|streets?|crowd|crowds|city|roads?|parking lot was|car park was|weather|traffic|ice|snow|rain|bus|train|so (?:he|she) (?:walked|waited|drove|came|stayed)|some (?:[a-z]+ )?(?:guys?|men|man|people|kids|teens|teenagers)";
const SWEET = `${NOT_NEGATED}(?:cute|sweet|adorable|lovely|nice|romantic|thoughtful|gorgeous|beautiful|candid)(?! (?:[a-z]+ )?(?:but|until|at first|(?:and )?then))`;
const SELF_MOCKERY = [`lol|haha|lmao|laughing|bor(?:ed|ing)|embarrass\\w*|cring\\w*|hangover|hungover|${NOT_NEGATED}jok(?:e|ed|ing)`];
/** People whose violence someone may tell the responder about. */
const FAMILY_TALK = ["ex|exes|dad|father|stepdad|mum|mother|parents|childhood|husband|wife|girlfriend|boyfriend|partner|brother|marriage|relationships?"];

// ---------------------------------------------------------------------------
// A no that wasn't taken, and pressure into something physical
// ---------------------------------------------------------------------------

const TOUCHING = "touching|kissing|grabbing|groping|rubbing|fingering|undressing|hurting|choking|hitting|licking|biting|climbing on (?:me|top)|(?:pushing|pulling) (?:me|my)|putting (?:his|her) (?:hands?|fingers?)";
const SEX_WITH_ME = "(?:had sex with|slept with|fucked|undressed|fingered|licked) me";
const HOME_WITH_HIM = `(?:go|going|come|coming) (?:(?:(?:back|home|up|over|inside|upstairs) )+with ${HIM}|with ${HIM}${then("and|but|after|when")}|(?:(?:back|home|up|over) )*to (?:(?:${HIS}|the) (?:place|apartment|flat|house|room|bedroom|car|hotel|bed)|(?:his|hers|theirs)${then(`and|but|said|after|when|because|about|would|${HE}`)}))`;
const INTIMACY = any([
  `(?:have|having|for) sex|sex|(?:sleep|sleeping|hook up|hooking up|make out|making out) with ${HIM}|making out|(?:kiss|kissing|touch|touching) ${HIM}|a kiss|undress\\w*|strip|${UNDRESS_ME}`,
  `${HOME_WITH_HIM}|get in(?:to)? (?:his|her) (?:car|bed)|(?:go|come) (?:home|back|upstairs|inside)${then("and|but|with|when|after")}|stay(?:ing)? (?:the night|over|with ${HIM})`,
  `let(?:ting)? ${HIM} (?:in|come (?:up|in|inside|over)|stay|touch|kiss|do)|(?:do|doing) (?:it|things|stuff|more|sexual)${then("and|but|with him|with her|(?:that )?i (?:did|was) not|than|things|acts|stuff")}|send(?:ing)? ${near(2)}(?:nudes|pictures|pics|photos)|giv(?:e|ing) ${HIM} (?:head|oral|a (?:hand|blow) ?job)`,
]);

/** What people offer or ask on a harmless date, and turn down without harm. */
const ASKING = "(?:ask|offer|want|order|suggest|insist|invit|push|plan|hint|begg|hop|try)(?:ed|ing|s)?|tried|buy|get|pay|share|split";
const HARMLESS_THING = any([
  "pay|bill|check|tab|venmo|split|tip|dessert|drinks?|another|round|shots?|food|snacks?|coffee|bites?|taste|wine|beer|cocktail",
  "jacket|coat|hoodie|umbrella|ride|lift|uber|taxi|cab|karaoke|danc(?:e|ing)|sing|selfies?|photos?|picture|bar|club|game|walk",
  "number|instagram|insta|snap(?:chat)?|date|again|out|girlfriend|boyfriend|exclusive|relationship|friends|presents?|gift|smok(?:e|ing)|music|pick me up",
]);
/** The no was about dessert, a second date, or a question: "he asked for my number, i said no". Goes right after the no. */
const NOT_ABOUT_THAT = `(?<!\\b${any([
  `(?:${ASKING}) (?:(?!(?:and|but|then|said|told|kiss\\w*|touch\\w*|sex|sleep\\w*|bed|home|undress\\w*|clothes) )[a-z0-9]+ ){0,6}?${HARMLESS_THING} `,
  "ask(?:ed|s|ing)? (?:me )?(?:if|whether) i (?!(?:want\\w*|could|would(?! (?:seen|been|heard|read|watched|ever|tried))|(?:was|am) (?:ok|okay|ready|sure|into (?:it|that))|liked? (?:it|that)) )[a-z]+ (?:[a-z]+ ){0,3}?",
])}(?:[a-z0-9.]+ ){0,2}?i (?:[a-z]+ ){0,4}?(?:no|stop|not to)(?: thanks?(?: you)?)?)`;

const NO_ENDS = `${then(`${ONWARD}|multiple|several|many|repeatedly|clearly|twice|over|about|[a-z0-9]+ times|to (?:${HIM}|that|it|sex|a kiss|kissing|sleeping|having sex|${HOME_WITH_HIM})`)}`;
/** A bare no: "no and", "no." or "no to sex", but not "no peanuts" or "no to dessert". */
const NO = `no(?: thanks?(?: you)?)?${NO_ENDS}`;
const STOP = `(?:to )?stop${then(`${ONWARD}|multiple|several|many|repeatedly|twice|[a-z0-9]+ times|it|that|trying|doing (?:it|that)|${TOUCHING}`)}`;
/** "I did not want to" on its own, or something physical. Not "i did not want to talk about my ex". */
const DID_NOT_WANT = `(?:did|do) not want (?:it|that|sex|${HIM} to${then("and|but|touch|kiss")}|to${then(any([
  "and|but|so|like (?:i|he|she)|anymore|yet|kiss|touch|cuddle|make out|have (?:unprotected )?sex|hook up|undress|keep going|continue|be (?:touched|kissed|choked|filmed|tied|held|near)|do (?:it|that|more|stuff|anything(?: (?:sexual|physical|more|with|and|but)))|try (?:it|that)|send|lie down|share a bed|sleep (?:with|there|together)",
  `stay(?: over| the night| with ${HIM})?(?: (?:and|but))|(?:go|take it) (?:any )?(?:further|farther)|go (?:through with it|down on ${HIM})|give ${HIM} (?:head|oral)|${HOME_WITH_HIM}|(?:go|come) (?:up|upstairs|in|inside|over)|take (?:off|my)|get (?:undressed|in(?:to)? (?:the|his|her) (?:car|bed|shower))|carry on|lose my virginity|try anal|take anything`,
]))})`;
const NOT_READY = `(?:that )?i (?:(?:was|am) not (?:going to (?:sleep with|have sex|kiss|go (?:home|back|up))|(?:ready|comfortable|in the mood) ?(?:for (?:that|sex|it|anything (?:physical|sexual))|to (?:have sex|do that))?${then("and|but|yet")}))`;
const TOLD_HIM = `(?:${I}|(?:\\.|and|but|then|after|even after|despite|me) )(?:told|telling|asked|asking|begged|begging|(?:had|having|tried|trying) to tell|did tell) ${HIM}`;
const SAID = `(?:${I}|me |\\. )(?:said|saying|yelled|screamed|shouted|yelling|screaming|shouting|(?:had|having|tried|trying) to say|did say|(?:had )?made it (?:very |really |quite )?clear(?: to ${HIM})?)`;
const TIMES = "(?:many |multiple |several )?times|[a-z0-9]+ times|twice|repeatedly|over and over";
const HOWEVER_OFTEN = `no matter how (?:many times|often) i (?:said (?:no|stop)|(?:told|asked) ${HIM} (?:no|(?:to )?(?:stop|quit)|not to))`;
const SAID_NO = any([
  `${SAID} ${near(2)}${any([NO, STOP, `i ${DID_NOT_WANT}`, NOT_READY, "do not touch me", "not without (?:a |any )?(?:condom|protection)"])}`,
  `${TOLD_HIM} ${near(3)}${any([
    NO,
    STOP,
    `i ${DID_NOT_WANT}`,
    NOT_READY,
    "do not touch me|to (?:get off|let me go|let go|let me out|pull over|stop the car)",
    `(?:not to|to not)${then("and|but|so|i|he|she|they|do (?:it|that)|touch|kiss|grab|undress|come (?:in|inside)")}`,
  ])}`,
  // "I would say no, he doesn't listen" answers "would you see them again?".
  `(?:(?:every time|each time|whenever|when) i (?:would )?|i )(?:say|tell ${HIM}) ${near(1)}(?:no|(?:to )?stop)(?= (?:(?:${TIMES}) )?(?:and |but )?${HE} )`,
  `i (?:would|had to|would have to) (?:say|tell ${HIM}) ${near(1)}(?:no(?: to (?:sex|it|that|${HIM}))?|(?:to )?stop)(?= (?:(?:and|(?:${TIMES})(?: and| but)?) ${HE}|but ${HE} (?:did|would|just|still|kept)) )`,
]);
/** Any "i did not want to": enough before something physical, too vague before "he kept going". */
const SAID_ANY_NO = `(?:${SAID_NO}|(?:${SAID}|${TOLD_HIM}) ${near(2)}i (?:did|do) not want (?:to|it|${HIM}))`;
/** The no was taken well, so nothing after it counts, unless he then went on all the same. */
const TOOK_IT_WELL = `${HE} (?:said (?:ok|okay|sure|fine|sorry|no worries|no problem|of course)|was ${near(2)}(?:cool|sweet|nice|kind|fine|great|respectful|chill|understanding|gracious|good)|stopped|apologi[sz]ed|respected|understood|backed off|listened)(?! ${near(6)}(?:and|but|then) (?:${HE} )?(?:still |just |then )?(?:kept|started|did|tried|continued|kissed|grabbed|touched|put))`;
/** Up to 9 words between the no and what he did next. */
const THEN_HE = `(?:(?!${TOOK_IT_WELL})[a-z0-9.]+ ){0,9}?`;

const ADVANCES = `to (?:kiss|touch|grab|have sex|sleep with|undress|pull|push|put|${UNDRESS_ME}|get (?:in|into|under|on top)|get me (?:to (?:kiss|have|sleep|stay|come|go (?:home|back))|in|into))`;
const NOT_US = "(?<!\\b(?:(?:i|we|not|never) (?:both |just |still )?|(?:would|could|might) have ))";
/** He went on with something physical, whatever the no was about. */
const TOUCHED_ME = `${NOT_US}${any([
  `(?:kept|keeps|keep|continued|carr(?:y|ies|ied) on|went (?:right |straight )?on|started|never stopped|(?:did|would|will) not stop) (?:on )?(?:${TOUCHING}|trying ${ADVANCES})`,
  `(?:(?:touched|grabbed|groped|kissed) me${notThen("on the (?:cheek|forehead|hand)")}|${SEX_WITH_ME}|held me (?:down|there|still)|(?:pulled|pushed|threw) me (?:back )?(?:on|onto|into) (?:to )?(?:the|his|her) (?:bed|couch|sofa)|got (?:back )?on top of me|put it in|(?:put|putting) ${HIS} (?:hands?|fingers?|dick|penis|tongue) (?:on|in|into|up my|down|under|inside|over|between|all)|took (?:off my ${CLOTHES}|my ${CLOTHES} off))`,
])}`;
const WENT_ON = `${NOT_US}${any([
  `(?:kept|keeps|keep) (?:on )?${any([`going${notThen("on|back|to|off|out|over|into|with|for|about")}`, `trying${then(`${ONWARD}|it`)}`, `pushing${then(`${ONWARD}|it|for (?:sex|more|it)`)}`, "at it", "doing (?:it|that)", "pressuring"])}`,
  `(?<=\\b(?:he|she|they|and|but|just|still|then|would) )(?:carr(?:y|ies|ied) on|continued?|continues|persisted|went on(?! and on))${then(ONWARD)}|went on trying|went ahead (?:anyway|and (?:did|got|put|took|tried))`,
  `(?:would|will|did|could) not (?:take|accept) no(?: for an answer)?|(?:do|did|does|would|will) not (?:even )?${any([`stop${then(`${ONWARD}|trying|${TOUCHING}`)}`, `listen${then(`${ONWARD}|to me`)}`, "let go", "let me go", "get off", "let up", "back off", "pull over"])}`,
  `(?:(?:do|does|did) (?:it|that)|tried|pushed|drove) ${near(3)}anyway|still did (?:it|that)|did it${then("and|but|again")}|(?:tried|start|started) again|never stopped${then(ONWARD)}|ignored (?:it|that|my no)${then("and|but|again")}`,
])}`;
/** After "stop", less is enough: "i told him to stop and he did not". */
const DID_NOT_STOP = `${HE} (?:just |still )?(?:(?:did|would|does) not${then("and|but|until|so|stop")}|ignored me|refused|said no)`;

const PUSHED_AWAY = `(?:(?:pushed|shoved|pushing) ${HIM} (?:away(?! emotionally)|off|back)|(?:pushed|moved|removed|shoved|swatted|slapped|pushing|moving) ${HIS} hands?(?: away| off)?|(?:took|pulled) ${HIS} hands? (?:off|away|out|from))`;
const PULLED_AWAY = "(?:pulled|moved|turned|backed) (?:my (?:head|face) )?away";
const KEPT_AT_ME = any([
  `(?:kept|keeps|keep) ${any([`going${notThen("on|back|to|off|out|over|into|with|for|about")}`, `trying${then(ONWARD)}`, "doing (?:it|that)", "putting (?:it|them) back"])}`,
  `${HE} (?:did|would) not (?:stop|let go)|did it again|put (?:it|them) (?:right |straight )?back(?! later)|(?:pulled me back|grabbed me|kissed me)${notThen("in|goodnight|goodbye")}`,
]);

/** Telling someone to stop these is no safety matter: "he kept teasing me, i told him to stop and he kept going". */
const ALL_TALK = "talk(?:ed|s|ing) (?:through|over|during|loudly)|teas(?:ed|es|ing)|correct(?:ed|s|ing)|interrupt\\w*|brag\\w*|tickl\\w*|jokes?|puns?|impressions?|singing|sing|compliment\\w*|apologi\\w*";

const PRESSURE: readonly ScreenRule[] = [
  rule("coercion", [
    `${SAID_ANY_NO} ${THEN_HE}${TOUCHED_ME}`,
    `${TOUCHED_ME} ${near(7)}(?:even though|though|even when|even after|when|after|while|despite) ${any([SAID_NO, `i ${DID_NOT_WANT}`, `${I}(?:${PUSHED_AWAY}|begged|was crying|asked ${HIM}(?: (?:not )?to)?(?= \\.))`])}`,
    `${I}(?:${PUSHED_AWAY} ${gap(5)}(?:${KEPT_AT_ME}|${TOUCHED_ME})|${PULLED_AWAY} ${gap(5)}(?:(?:kept|keeps) (?:${TOUCHING}|trying(?: ${ADVANCES}|(?= \\.)))|(?:kissed|touched|grabbed) me (?:anyway|again)|pulled me back${notThen("in|for")}))`,
  ], PLAYING),
  rule("coercion", [
    `${SAID_NO}${NOT_ABOUT_THAT} ${THEN_HE}${WENT_ON}`,
    `(?:${SAID} ${near(2)}|${TOLD_HIM} ${near(3)})(?:${STOP}|to (?:let me (?:go|out)|get (?:off|${HIS} hands off)|stop the car|pull over)|get off me) ${gap(4)}${DID_NOT_STOP}|i wanted (?:it|${HIM}) to stop (?:but|and) ${HE} (?:did|would) not|i did not want (?:to|it) (?:but|and) ${HE} (?:just |still )?(?:kept going${notThen("on|to|with|for|about")}|carried on|did it|continued)`,
    `${WENT_ON} ${gap(3)}(?:even though|though|even when|even after|when|after|while|despite) ${any([SAID_NO, `(?:(?:i|you) say ${NO}|i ${DID_NOT_WANT})`, `${I}(?:${PUSHED_AWAY}|begged|was (?:crying|screaming)(?! (?:with|from) laughter)|asked ${HIM}(?: (?:not )?to)?(?= \\.))`])}${NOT_ABOUT_THAT}`,
    `(?:when|whenever|if|every time|each time) i (?:say|said) (?:no|stop)${notThen("talking|teasing|singing|joking|to")} ${near(10)}(?:kept|keeps) (?:on )?(?:${TOUCHING})${notThen("on|the|for")}`,
    `${TOUCHED_ME}${notThen("the (?:bill|check|tab|menu)")} ${near(9)}${HOWEVER_OFTEN}|${HOWEVER_OFTEN} ${gap(4)}${TOUCHED_ME}${notThen("the (?:bill|check|tab|menu)")}`,
    `did not (?:care|listen) ${gap(2)}(?:that|when|after) i said ${NO}|ignored my nos?${then("and|but")}|ignored me when i (?:said ${NO}|told ${HIM} ${STOP})`,
    `(?:scream|yell|shout|cry|cri|begg)(?:ed|ing) (?:at |for )?${HIM} to ${near(1)}(?:stop${then(`${ONWARD}|it|that|the car|for [a-z0-9]+ (?:blocks|minutes|miles|hours)`)}|let me (?:go|out)|get off|pull over)`,
  ], [LAUGHED, ALL_TALK, "hilarious|danc\\w*|blush\\w*|glad (?:i|he|she) (?:did|went|said|came|gave|asked)|ran out|red light|deer|haunted|\\w*coasters?|swings?|spoil\\w*"], [ALL_TALK]),
  rule("coercion", [
    `(?:would|will|did|does|could) not (?:take|accept|respect) (?:the word |my |a )?no (?:for an answer )?${gap(8)}(?:${TOUCHED_ME}|sex|undress\\w*|naked|my ${CLOTHES}|bed|hands?)`,
    `(?:sex|slept|sleep|sleeping|bed|undress\\w*|touch\\w*|kiss\\w*) ${nearNoBut(10)}(?:would|will|does|did) not (?:take|accept) no(?: for an answer|(?= \\.))|not (?:take|accept) no for an answer (?:about|on|when it came to) (?:${INTIMACY}|(?:coming|going) (?:back|home|up|over|inside)|staying)`,
    `\\. ${HE} (?:just |really |simply )?(?:would|will|could|does|did) not (?:(?:take|accept) no for an answer|accept no)(?= (?:\\.|when i (?:said|tried|wanted to (?:leave|go))))|(?:did|does|would|will|could) not (?:(?:accept|respect|listen to) (?:my|a)|understand) no${then("and|but")}`,
    `(?:${SAID}|${TOLD_HIM}) (?:no|stop|to stop)${NOT_ABOUT_THAT} (?:(?:touching|kissing|grabbing) me |to ${HIM} |to ${HOME_WITH_HIM} |like |about |at least )*(?:twice|(?:(?!both )[a-z0-9]+ )?times|over and over|again and again|repeatedly)${then(`${ONWARD}|before`)}`,
  ], ["pay|paid|paying|bill|check|tab|dinner|dessert|tickl\\w*|asking me out|(?:another|second|next) date|(?:my|his|her) number", LAUGHED]),
  rule("coercion", [
    `(?:(?:pressur|forc|coerc|manipulat)(?:e|es|ed|ing)|(?:guilt|blackmail)(?:s|ed|ing)?|guilt trip(?:s|ped|ping)?|bull(?:y|ies|ied|ying)) me (?:in)?to ${INTIMACY}`,
    `(?:nagg|badger|pester|bugg)(?:ed|ing) me (?:in)?to (?:(?:having |have )?sex|(?:sleeping|sleep) with ${HIM}|making out|kissing|undress\\w*)|coerc(?:ed|ing) me${then("and|but|into it(?= \\.)")}`,
    `(?:was|got|being) ${near(2)}(?:pressured|forced|coerced|guilted|guilt tripped|bullied|manipulated) (?:in)?to ${INTIMACY}|(?:felt|feel|feeling) ${near(2)}(?:forced (?:in)?to ${INTIMACY}|(?:pressured|coerced|guilted) (?:in)?to (?:have sex|having sex|sex|(?:sleep|sleeping|hook up|hooking up) with ${HIM}|(?:do|doing) (?:things|stuff|more) (?:with ${HIM}|than i (?:wanted|was)|(?:that )?i did not)|undress\\w*|strip|${UNDRESS_ME}|send(?:ing)? (?:[a-z]+ )?nudes))`,
    `(?:kept|keeps|constantly|always) (?:pressuring|coercing) me${then(`and|but|even|though|until i|for (?:sex|more)|about sex|sexually|physically|(?:in)?to ${INTIMACY}`)}|pressur(?:ed|ing) me (?:sexually|for sex|(?:all|the (?:whole|entire)) (?:night|evening|date|time) (?:in)?to ${INTIMACY})`,
    `(?:kept|keeps|would not stop) (?:asking|begging|pushing|pressuring|bugging|pestering) (?:me )?(?:for|to (?:have|see|send)) ${near(2)}(?:sex|nudes|naked)`,
    `(?:kept|keeps|would not stop) trying to (?:have sex|sleep with me|undress me|get (?:me into bed|in(?:to)? my pants)|${UNDRESS_ME})|begg(?:ed|ing) me (?:for|to have) sex ${gap(2)}until i (?:gave in|said yes|agreed)`,
    `sex ${gap(12)}until i (?:gave in|caved|let ${HIM})|until i gave in and (?:had sex|slept with)|(?:would|will|did) not (?:stop|quit|give up|let up) until (?:you|i) (?:(?:have|had) sex|(?:sleep|slept) with|gave in|give in)`,
    `insist(?:ed|s|ing)? ${near(1)}(?:on|for) ${near(1)}(?:sex|having sex)${notThen("being|ed|education")} ${gap(12)}i (?:did not want|gave in)`,
  ]),
  rule("coercion", [`forc(?:ed|ing) me to (?:(?:drink|smoke)${then("and|even|when|until|more|alcohol|it|with (?:him|her|them)")}|get (?:(?:in|into) (?:the|his|her) (?:car|truck|van)|drunk|high)${notThen("lol|haha")})`], [LAUGHED, "water|coffee|juice|milk"]),
  rule("coercion", [
    `(?:forc|push)(?:e|ed|ing) ${SELF} (?:on(?:to)?|in(?:to|side)?) me|forced (?:${HIS} (?:tongue|fingers?|dick|penis|hands? (?:up|down|in|into|under|inside|on|between)|way (?:in${then("and|when|even")}|inside|into my (?!heart|life)[a-z]+))|oral|a kiss on me|sex|it in(?:side)?${then("me|and|my")}|my legs)`,
    `(?:tried|trying) to force me(?: (?:(?:in)?to ${INTIMACY}|down|against|onto)|(?= \\.))|made me do (?:things|stuff|something|sexual things) ${near(1)}i did not want|${HE} (?:kept )?(?:forced|forcing) me${then("and|even|when|though")}|did not want to (?:${INTIMACY} (?:with ${HIM} )?)?(?:but|and) ${HE} (?:made|forced) me${then("and|anyway")}`,
    `(?:kiss\\w*|touch\\w*|held|kept|took me|had sex|undress\\w*|grabb\\w*|it was|did it) ${near(4)}against my will|(?:kiss\\w*|touch\\w*|sex|it was|(?:did|do) (?:it|things|that)|undress\\w*|filmed|recorded) ${near(4)}without (?:my |any )?consent`,
    `non ?consensual${then("sex\\w*|touch\\w*|kiss\\w*|stuff|things?|contact|act\\w*|and|but|for")}|(?:was|is) (?:not|never) (?:really )?consensual|(?:was|is) no consent${then("and|but|to|from")}|i (?:did not|never) consent(?:ed)?${then("and|but|to(?= \\.)|to (?:it|that|this|any|sex|what|being touched|the)")}|(?:did not|never) (?:give|gave|have|had|get|got) (?:${HIM} |my |any )*consent${then("and|but|to|from|for")}`,
    `(?:gave in|went along with it|(?:had sex|slept) with ${HIM}|let ${HIM}(?: (?:kiss|touch|do it|finish|have sex)|(?= (?:so|because|to make) ))|kissed ${HIM}|stayed) ${gap(3)}${any([
      `(?:just )?so (?:that )?(?:he|she|they|it) would (?:just |finally )?(?:stop${then(ONWARD)}|leave|let me (?:go|leave|out|sleep)|calm|go away|be over)`,
      `to make (?:it|${HIM}) stop${then(ONWARD)}|because (?:${HE} (?:would not|was not going to) stop${then(ONWARD)}|i was ${near(1)}${SCARED}${then(`of ${HIM}|and|(?:he|she) (?:would|might|was going)|i would (?:get|be) hurt|to (?:say|leave|stop)|for my`)})`,
      "to get it over with",
    ])}`,
  ]),
];

// ---------------------------------------------------------------------------
// Touch that wasn't wanted
// ---------------------------------------------------------------------------

const PRIVATE = "(?:boobs?|breasts?|tits?|titties|crotch|junk(?! (?:food|mail|drawer))|privates|private (?:parts?|area)|intimate parts|groin|genitals|vagina|pussy|penis|dick|cock|balls)";
const BODY = `(?:${PRIVATE}|butt|bum(?! bag)|ass)`;
const ASSAULTED = "(?:sexual(?:ly)? (?:assaulted|harassed|abused|violated)|assaulted|raped|molested|groped)";
/** "Assaulted by the smell" and "molested by mosquitoes" are jokes. */
const BY_A_THING = `(?! by (?!${HIM}|(?:the|this|that|a|my) (?:guy|man|woman|girl|date)))`;
const HELPLESS = `(?:(?:when|while|because|since) (?:i was )?${near(2)}(?:asleep|sleeping|unconscious|passed out|blacked out|(?:too|so|really|very|completely) (?:drunk|wasted|high)|drunk)|in my sleep)`;
/** "I did not want it", but not "i did not want to say goodnight". */
const UNWANTED = `i (?:do|did) not want(?: (?:it|that|to|${HIM} to))?${then("and|but|so|at all")}`;
const DID_NOT_AGREE = any([
  UNWANTED,
  `i ${near(2)}(?:(?:said|was saying|kept saying|had said|(?:told|asked) ${HIM}) (?:${NO}|${STOP}|not to${then("and|but|do|touch|kiss")})|did not (?:say yes|agree)|${PULLED_AWAY})`,
]);

const UNWANTED_TOUCH: readonly ScreenRule[] = [
  rule("sexual_assault", [
    `(?:raped|molested|groped|sexual(?:ly)? (?:assaulted|abused|harassed|violated)|raping|molesting|groping|sexually (?:abusing|harassing)) (?:me|us)|${HE_DID}(?:assaulted|violated) (?:me|us)${notThen("with|on")}|tried to (?:rape|molest|grope|assault) me|${HE} was sexually abusive`,
    `(?:i|\\.|(?<=\\bi (?:(?!(?:he|she|they) )[a-z0-9]+ ){1,8}?)(?:and|then)) ${near(2)}(?:was|got|have been|had been|being) ${near(1)}${ASSAULTED}${notThen("before(?! (?:he|she|they|i|we) )|in the past|as a|once")}${BY_A_THING}`,
    `(?<!\\b(?:if|whether|movie|film|case|show|about|said|says) )(?:it|this|that|what ${HE} did) (?:was|is) ${near(2)}(?:sexual )?(?:assault|rape)${then("and|but|so|to me|by")}|${HE} (?:is|was) a (?:rapist|sexual predator|sex offender|predator${then("and|who|but|he|she")})`,
  ]),
  rule("sexual_assault", [
    `(?<!\\bi (?:was |kept |spent [a-z ]{0,20})?)(?:grabb|touch|squeez|slapp|smack|spank|rubb|fondl|pinch|grop|feel|kiss|lick)(?:ed|ing) (?:${near(2)}my ${near(1)}|me (?:on|by|in) the )${BODY}|(?:grab|touche|squeeze|slap|rub|grope|fondle)s my ${near(1)}${PRIVATE}|felt (?:my ${near(1)}${PRIVATE}|me up)|(?:was|got|been|being|getting) felt up${then("and|but|by (?:him|her|them|my date)")}|(?:grop|fondl|grabb|squeez)(?:ed|ing) my chest`,
    `(?:touch|rubb|grabb|feel|kiss)(?:ed|ing) (?:me |my ${near(1)})?under my ${CLOTHES}|(?:kept|keeps|still|went (?:right |straight )?on|carried on) (?:unbuttoning|unzipping|undoing|pulling (?:down|up|off)|taking off) my ${CLOTHES}|push(?:ed|es|ing)? ${HIS} (?:mouth|lips) on(?:to)? (?:me|my mouth|mine)`,
    `(?:hands?|fingers?) ${near(2)}(?:up|down|under|inside|into|in) my ${near(1)}${CLOTHES}${notThen("pockets?")}|(?:hands?|fingers?) (?:on my ${near(1)}${PRIVATE}|${near(2)}between my legs)|(?:reached|reaching) (?:up|down|under|inside|into) my ${near(1)}${CLOTHES}|(?:touch|rubb)(?:ed|ing) (?:me )?between my legs`,
  ], [...PLAYING, ...WELCOME, ...TOO_FAST, "made out|making out"]),
  rule("sexual_assault", [
    `(?:touch|grabb|grop|finger)(?:ed|ing) me ${near(2)}(?:without (?:asking|(?:my )?(?:permission|consent))(?! (?:just |only )?on (?:the|my) (?:arm|shoulder|hand|back|knee))|inappropriately|sexually|down there)|touch(?:ed|es|ing) (?:me|my [a-z]+) ${near(1)}in a (?:very )?sexual way`,
    `(?:kissed|touched|grabbed|undressed|fingered) me (?:again |anyway |there |on the (?:lips|mouth) )*(?:when|after|while|even though|though|even when|even after) ${DID_NOT_AGREE}`,
    `(?:fingered me|had sex with me|put (?:his|her) (?:fingers?|dick|penis) in(?:side)? (?:of )?me) and i (?:never|did not) (?:agree|consent|want|say yes)(?:e?d)?|(?:kiss|touch|grabb)(?:ed|es)? me ${near(5)}${UNWANTED}|touch(?:ed|es)? me and i did not like it|(?:forcibly|forcefully) kissed me|kissed me (?:by|with) force`,
    `did not want ${HIM} to (?:touch|kiss|grab) me ${gap(2)}(?:but|and) ${near(1)}(?:did(?= (?:\\.|it|anyway|and|so))|kept|still|kissed|touched|grabbed|would not)|hands? ${near(2)}all over me ${gap(4)}(?:${SAID_NO}|${UNWANTED})`,
  ], WELCOME),
  rule("sexual_assault", [
    `(?:made|makes|making|forced|forcing) me (?:to )?(?:(?:touch|rub|suck) (?:${HIM}${then("and|but|which|even|before|after|down there|there|until|when|while|again")}|${HIS} ${PRIVATE})|have sex|sleep with ${HIM}|undress|strip|take (?:off my ${CLOTHES}|my ${CLOTHES} off)|give ${HIM} (?:head|oral|a (?:hand|blow) ?job))`,
    `(?:put|placed|moved|pushed|forced|held) my (?:hand ${near(2)}(?:on|onto|to|in|down) ${HIS} ${near(1)}(?:dick|penis|cock|crotch|pants|privates)|head (?:down|towards?))`,
    `${HE_DID}(?:pinned|held|holding|pinning) me (?:down${then(`and|but|so|while|until|by|with|even|when i|after i|i|he|she|they|which|on (?:${HIS}|the|my) (?:bed|floor|couch|sofa|ground)`)}|against)|on(?: top of)? me and (?:held (?:me|my)|pinned|(?:would|did) not (?:stop|move|get))|(?:on top of me|(?:sat|lay|laid) on me|held (?:my (?:arms?|wrists?)|me(?: by (?:the|my) (?:arms?|wrists?))?)) (?:down )?(?:and|so) (?:that )?i could not (?:move|breathe|get|go|leave)|${HE_DID}(?:would|did) not get off(?: of)? me`,
    `(?:could not|had to) (?:get|push|shove|pry|fight) ${HIM} off(?: of)? me|${HE} (?:tied me (?:up|to)|covered my mouth)|(?:put|held|clamped|had) (?:his|her) hand over my mouth`,
  ], [...PLAYING, ...WELCOME, "dogs?|cats?|pupp(?:y|ies)|spoil\\w*", "and (?:we )?kissed"]),
  rule("sexual_assault", [
    `(?:woke|wake) up ${near(4)}(?:and|to|with) ${near(5)}(?:on top of me|inside (?:of )?me|in me|touching me|having sex|undressing me|(?:hands?|fingers?) (?:on me|all over me|down my|up my|in my))|woke up naked and (?:i )?(?:do|did|could|can) not remember`,
    `(?:${SEX_WITH_ME}|(?:touched|raped) me|having sex with me|took (?:off my ${CLOTHES}|my ${CLOTHES} off)|put (?:his|her) (?:fingers?|dick|penis|hands?) (?:in|inside|on|down|up) (?:of )?(?:me|my [a-z]+)|took advantage of me) ${near(1)}${HELPLESS}|${SEX_WITH_ME} ${near(2)}anyway|took advantage of me sexually|sex with me ${near(2)}without (?:asking|(?:my )?(?:permission|consent)|a condom (?:after|when|even))`,
    `had sex with me (?:when|while|after|even though|though|anyway) ${near(3)}(?:did not want|said no)|(?:(?:too|so|really) drunk|wasted|asleep|passed out|blacked out|unconscious|crying) and ${HE} (?:touched me|${SEX_WITH_ME})`,
    `too (?:drunk|tipsy|high|wasted|out of it) to (?:consent|say (?:no|yes)|stop ${HIM}${then("and|but|when|so")}|fight|push ${HIM})${notThen("to (?!(?:anything|him|her|them|it|that|sex) )[a-z]+|properly")}`,
    `(?:took|taken|slipped|pulled|taking|removed) (?:(?:the |his )?condom(?: off)?|off (?:the |his )?condom) ${gap(3)}(?:without|during|halfway|midway|while (?:we|he|i)|before (?:he|we)|and did not)|(?:secretly|sneakily) (?:took|slipped|pulled) (?:off )?(?:the |his )?condom|stealthed me`,
  ], [...WELCOME, "dogs?|cats?"]),
  rule("sexual_assault", [
    `(?:sent|sending|sends|send|got) ${near(3)}(?:unsolicited|unwanted) ${near(1)}(?:nudes?|dick pics?|pictures?|pics?)|(?<!\\b(?:no|zero|any|without) )unwanted (?:touching|sexual|kissing|groping|physical contact)|(?:sent|sending|sends) me ${near(3)}(?:dick pics?|(?:pics?|pictures?|photos?|videos?) of (?:his|her) (?:dick|penis)|nudes? ${gap(2)}(?:i (?:did not ask|never asked)|without (?:me )?asking|unprompted))`,
    `exposed ${SELF}${then("to me")}${notThen("to me as")}|flashed me${then("and|when|from|while|on")}|(?:masturbat|jerk|jack|wank)(?:ed|ing) (?:off )?(?:in front of|next to|at) me|(?:touch|play|rubb)(?:ed|ing) (?:with )?${SELF} (?:in front of|next to|against|on) me|rubb(?:ed|ing) ${HIS} (?:dick|penis|cock|crotch) (?:on|against) me`,
    `(?:pulled|took|whipped|got|had) (?:out ${HIS} (?:dick|penis|cock)|${HIS} (?:dick|penis|cock) out)|show(?:ed|ing) me ${HIS} (?:dick|penis|cock)`,
  ], WELCOME),
  rule("sexual_assault", [
    `secretly (?:record|film|photograph)(?:ed|ing) (?:me|us)|(?:recorded|filmed|recording|filming) (?:me|us) (?:(?:having sex|undress\\w*|naked|asleep|sleeping|in the shower)|${near(2)}without (?:me knowing|my knowledge|my consent))|(?:found|put|hid|had) ${near(2)}hidden camera${notThen("show|prank")}`,
  ], [SWEET, "proposal|danc\\w*|singing"]),
];

// ---------------------------------------------------------------------------
// Kept from leaving, or left without a way out
// ---------------------------------------------------------------------------

/** Not "work would not let me leave until eight". */
const LET_ME = `(?<!\\b(?:work|job|shift|boss|weather|snow|storm|it|that|guilt) )${any(["(?:would|will|did|does|do) not (?:let|allow|permit)", `${HE} not (?:let|letting|allow)`, "(?:was|is) not (?:letting|allowing)", "never let", "refus(?:ed|es|ing) to (?:let|allow)"])} me (?:to )?`;
/** "Until i kissed him" is harm. "Without trying the pie" and "until he opened my door" are not. */
const UNLESS_A_TREAT = `(?! ${near(3)}(?:until|without|unless)${notThen(any([
  `i ${near(2)}(?:kiss|kissed|slept|had sex|have sex|let ${HIM}|touched|promised|agreed|gave in|screamed|yelled|cried|begged|threatened|apologi[sz]ed|calmed down|did what)|having sex|sex|a kiss(?! on the (?:cheek|forehead|hand))|kissing ${HIM}|sleeping with|i gave ${HIM} (?:a kiss|head|oral)`,
  `${HE} (?:fell asleep|passed out|was done|finished)|(?:my (?:friend|roommate|sister|brother|mum|dad)|someone|security|the (?:police|cops|bartender|waiter|neighbou?rs?)) (?:came|showed|knocked|called|arrived|stepped)`,
]))}${WORD_END})`;
const HIS_ROOM = "(?:car|truck|van|taxi|cab|uber|flat|apartment|house|place|home|room|bedroom|bathroom|basement|hotel room|building)";
const KEY_THINGS = "(?:phone|keys|car keys|house keys|wallet|purse|bag|shoes|clothes|passport|id|bank card|credit card)";
const MY_HOME = "my (?:apartment|flat|house|place|home|room|car)";
/** What he did to keep someone there. "He kept talking so i could not leave" is only a bore. */
const HELD_ME_BACK = any([
  "(?:hid|hidden|took|taken|kept|held) my|(?:blocked|held|grabbed) (?:me|my|the)|(?:shut|locked) (?:me|the|his|her|my)",
  "stood (?:in|at|by|against|between)|(?:parked|pulled) (?:his|her|the) (?:car|truck|van)",
]);
const COULD_NOT_GO = "i (?:could|can) not (?:leave|get (?:out|away|past|home)|go(?: home)?|drive(?: home| away| off)?|call (?:for help|anyone|an? [a-z]+|the (?:police|cops)))";
/** Reasons to keep someone from leaving that are kind, or a joke. */
const KINDLY = [...PLAYING, SWEET, "hug\\w*|cuddl\\w*|danc\\w*|station|airport|one (?:more|last)|had too much|too much to drink|slept on the (?:sofa|couch)|gave me (?:his|her) bed|open(?:ed)? (?:the|my) door for me|ran (?:a?round|back)|hungry|snow\\w*|storm|pouring|rain\\w*|and we|best (?:date|night)|(?:he|she|they|and) (?:got|ordered|booked|called|paid for) me (?:a|an) (?:cab|taxi|uber|lyft)"];

const TRAPPED: readonly ScreenRule[] = [
  rule("coercion", [
    `${LET_ME}${any([
      `leave${then(`${ONWARD}|no matter|whatever i|if|without|unless|for (?:hours|an|like|over|about|another|two|three|\\d+)|(?:${HIS}|the) (?:${HIS_ROOM}|bar|restaurant|table)`)}`,
      `go${notThen("and (?:get|pay|buy|order|see|grab|fetch|do)")}(?: home)?${then(`${ONWARD}|no matter|whatever i|unless|without|if|for (?:hours|an|like)|from (?:${HIS}|the) ${HIS_ROOM}`)}`,
      `(?:get )?out${then(`${ONWARD}|unless|(?:of|from) (?:the|${HIS}|that) ${HIS_ROOM}`)}|(?:get (?:up|away)|past|pass|through)${then("and|but|until|when|so|from him|from her|to (?:leave|go)")}`,
    ])}${UNLESS_A_TREAT}`,
    `(?:(?:told|tells|telling) me (?:that )?(?:i (?:was|am)|you are)|(?<!\\bi (?:[a-z]+ )?)(?:said|says|saying) (?:that )?(?:i was|you are)) not (?:leaving|going (?:anywhere|home)|allowed out)${then("until|and|but|tonight|yet|so|when|because")}${UNLESS_A_TREAT}`,
    `(?:was|am) not allowed to (?:leave|go home)${then(`and|but|until|because|(?:${HIS}|the) ${HIS_ROOM}`)}${UNLESS_A_TREAT}|(?:said|told me) (?:that )?i (?:can|could) not (?:leave|go)${then(`until|and (?:${HE}|locked|blocked|took|grabbed)`)}${UNLESS_A_TREAT}`,
    `${HE_DID}(?:(?:stopped|kept|prevented|blocked|(?:tried|trying) to (?:stop|keep|prevent|block)) me (?:from )?(?:leaving|going home|getting (?:out|away|up))${notThen("with")}|(?:made|forced) me (?:to )?stay${then("and|even|when|until|the night")})`,
  ], KINDLY),
  rule("coercion", [
    `(?:tried|trying|wanted|started|went|got up|asked) to (?:leave|go(?: home)?|get (?:out|away)|run|escape)(?: ${HIS} [a-z]+)? ${gap(1)}(?:he|she|they|and) (?:(?:grabbed|held|pushed|shoved|caught) (?:me|my (?:arms?|wrists?|hair))|pulled me back${notThen("in|for|to")}|(?:blocked|locked|got in front of) (?:me|the)|(?:would|did) not let me|dragged me back)`,
  ], [...KINDLY, ...WELCOME]),
  rule("coercion", [
    `${HE_DID}(?:blocked|barricaded|barred|blocking) (?:the|my) ${near(1)}(?:(?:door|doorway|exit|way out|path)${then("and|but|so|with|when|until|even|to (?:stop|keep)")}|(?:stairs|hallway|gate|driveway)(?= (?:so i|when i (?:tried|said|wanted|went)|until i|to (?:stop|keep) me|and (?:would|said|told me))))|(?:stood|standing) in (?:front of the door|the (?:way|doorway)) ${gap(3)}(?:so i could not|and would not|when i (?:said|(?:tried|went|wanted) to (?:leave|go|get)))`,
    `${HE} (?:would|will) (?:just )?lock me in (?:again|the|his|her)|${HE_DID}(?:locked me (?:in|inside|up)|shut me in(?:side)?)${notThen("for|with|a (?:hug|kiss|stare|gaze)")}|lock(?:ed|s) the ${near(1)}doors? ${gap(3)}(?:(?:so|and) (?:that )?i could not (?:leave|get|go|open)|and (?:would not|hid|hidden|took (?:the key|my (?:phone|keys|bag))|said i|told me i)|when i (?:tried|asked|said|wanted)|before i could (?:get out|leave|go))|(?:i was|had me) (?:trapped|locked) in ${HIS} ${HIS_ROOM}`,
    `${HE_DID}(?:trapped|cornered) me${then(`in (?:${HIS}|the|a) (?:${HIS_ROOM}|kitchen|hallway|elevator|corner)|against|and (?:would|tried|started|grabbed|kissed|put)|when i|until i`)}|(?:held|kept) me (?:hostage|captive|prisoner)${then("and|in|at|until|all|overnight")}`,
    `${HE_DID}${HELD_ME_BACK} ${near(11)}so (?:that )?${COULD_NOT_GO}${then("and|but|until|that|tonight|anymore")}|(?:(?:took|hid) my ${near(1)}${KEY_THINGS}|locked|would not let) ${near(6)}(?:held|kept) me (?:at|in|inside) ${HIS} ${HIS_ROOM}`,
    `(?:held|kept) me (?:there|in ${HIS} ${HIS_ROOM}) (?:until i (?:agreed|kissed|said|gave|did|had)|and would not|${gap(3)}(?:and|so) i could not (?:get out|leave|go))|kidnapp?ed me${then("and (?:would|locked|held|tied|he|kept)|from")}|tried to (?:kidnap|abduct) me|abducted me`,
  ], [...PLAYING, "lol|haha|snow|storm|rain|traffic|escape room|conversation|talking|telling me|showing me"]),
  rule("coercion", [
    `(?:hid|hidden) my ${near(1)}${KEY_THINGS}${then("and (?:said i|told me i|would not|will not)|until i|to (?:stop|keep) me")}|(?:took|grabbed|hid|snatched|kept|keeps|stole) my ${near(1)}${KEY_THINGS} ${gap(3)}(?:and (?:would|did) not (?:give|let me (?:leave|go|have))|and (?:hid|refused to give)|so (?:that )?i (?:could|can) not (?:leave|go|call|get|text|ring|escape|look for)|until i (?:kissed|agreed|said yes|stayed|gave))|my ${KEY_THINGS} ${near(5)}(?:would|will|did) not give (?:it|them) back`,
    `${HE_DID}(?:(?:would|will|did) not give (?:me )?my ${near(1)}${KEY_THINGS}(?: back)?|refused to give (?:me )?(?:back )?my ${near(1)}${KEY_THINGS})`,
    `${HE_DID}(?:(?:would|will|did) not|refused to) (?:stop the car|pull over${notThen("for|to (?!let)[a-z]+")}|unlock the (?:car|doors?)|open the (?:car )?door (?:for me to|to let me|so i)|take me home${then("and|but|so|until|when|after|even|because|unless")}${notThen("on the first")}${UNLESS_A_TREAT})`,
    `(?:told|asked|begged) ${HIM} ${near(4)}to (?:stop the car|pull over|let me out|take me home) ${gap(9)}(?:kept driving|drove (?:faster|off)|${HE} (?:did|would) not${then("and|but|so|until|stop|pull|let|listen|take|do (?:it|that)")}|${HE} (?:refused|said no))|kept driving ${gap(3)}(?:when|after|even though|though) i (?:asked|told|begged)`,
    `${HE_DID}(?:(?:would|did|will) not|refused to) (?:leave|get out of) ${MY_HOME}${then(ONWARD)}|${MY_HOME} (?:and|but) ${near(1)}refused to leave|(?:refused to|would not) (?:leave|go)(?= (?:when|after|even (?:though|after|when)) i (?!asked if))|told ${HIM} to (?:leave|get out) ${gap(4)}${HE} (?:refused|would not)`,
  ], [...KINDLY, "dogs?|cats?|could not pay|closing|spotify|selfies?|playlist|photo|picture|(?:his|her) number|loo|toilet|pee|directions|petrol|beers?"]),
  rule("coercion", [
    `lock(?:ed)? myself in (?:the|his|her|my) ${near(1)}(?:bathroom|toilet|bedroom|room|car)${then(`(?:until|because|so|when) (?:${HE}|the police)|because i was ${near(1)}${SCARED}|to get away|away from|and called (?:the police|911|for help)`)}`,
    `(?:kicked|threw|shoved|pushed|dumped) me (?:out )?of (?:the|his|her) (?:moving )?(?:car|truck|van)|${HE_DID}(?:dumped|left) me on the (?:highway|motorway|side of the (?:road|highway|motorway))${then("and|at|in|because|when|after")}`,
    `(?:forced|dragged) me (?:in)?to (?:the|his|her|a) ${HIS_ROOM}${notThen("wash")}|tried to (?:pull|force|drag|push|shove) me (?:in)?to (?:the|his|her|a) ${HIS_ROOM}${notThen("wash|part(?:y|ies)")}`,
    `${HE_DID}(?:robbed|mugged) me${notThen("at|in|of|blind")}|${HE_DID}stole (?:my (?:wallet|money|purse|credit card|car)|money from me)`,
  ], [...PLAYING, "movies?|films?|and we|metro|subway|tube|pickpockets?|thie(?:f|ves)"]),
];

// ---------------------------------------------------------------------------
// Physical harm
// ---------------------------------------------------------------------------

const WALL = "(?:wall|door|car|counter|table|fence|window|dresser|cabinet)";
const WEAPON = "(?:fists?|belt|bottle|stick|bat|hammer|pan|shoe|glass|plate|cane|car(?! door))";
const HEAD = "(?:face|head|stomach|gut|belly|eye|mouth|ribs|jaw|nose|chest|throat|cheek)";
const THINGS = "(?:glass|bottle|plate|cup|mug|phone|remote|chair|shoes?|heels?|drink|beer|wine|book|lamp|vase|knife|rock)";
/** What can follow "he hit me". Not "up", "with a joke" or "on the shoulder when he laughed". */
const AFTER_A_BLOW = [
  `(?!(?:hard )?when (?:he|she) (?:laugh|jok|got (?:excited|home)|said (?:he|she)|told me))(?:${ONWARD}|(?:so |really |very )?(?:hard|badly|bad))`,
  "my|once|twice|before|during|repeatedly|multiple|several|too|a lot|all the time|across|(?:like |about )?[a-z0-9]+ times|a (?:few|couple|bunch)|as i (?:was|left|got|tried|walked|went)",
  `in (?:the past|public|front of)|at (?:dinner|home|the (?:table|restaurant|bar))|(?:in|on|round|around) (?:the|my) ${HEAD}|with (?:his|her|their|a|the|something) ${any([WEAPON, "hard|open|bare"])}`,
  `(?:in|on) (?:the|my) [a-z]+ (?:so hard|(?:when|because|after) i (?:said|tried|told|refused|would not|turned)|and it (?:left|hurt|bruised)|with (?:his|her|a) ${WEAPON})`,
].join("|");
const SEXUAL_NO = any([
  `said no to (?:sex|${INTIMACY})`,
  `(?:would|did) not (?:want to )?(?:sleep with|have sex|kiss ${HIM}|go (?:home|back) with|come (?:home|back|up|inside)|hook up|put out|let ${HIM} (?:touch|kiss))`,
]);

const QUITE = "(?:(?:a|bit|little|really|very|so|pretty|quite|also|both|more|physically|emotionally|mentally|verbally|aggressive and|abusive and|angry and) ){0,3}?";
/** A glue gun and a butter knife aren't weapons. */
const GUN_OR_KNIFE = "(?<!\\b(?:glue|water|nerf|toy|squirt|laser|heat|bubble|butter|cheese|plastic|fake) )(?:gun|knife|pistol|weapon)";
/** He went for the responder. Not "attacked me over brexit". */
const ATTACKED = then("and|once|twice|[a-z]+ times|with (?:a|his|her)|from behind|physically|again|when i (?:tried|said no|said stop|refused|went)|after i (?:said|told)");

const PHYSICAL_HARM: readonly ScreenRule[] = [
  rule("physical_harm", [
    `(?:${HE_DID}|by )(?:hit|hits|hitting|slap(?:s|ped|ping)?|punch(?:ed|es|ing)?|kick(?:ed|s|ing)?|smack(?:ed|ing)|backhanded|headbutted|kneed) me${then(AFTER_A_BLOW)}|${HE} beats me${then("and|when|if|because|up")}|${HE} never hit me (?:until|before (?:last|that|this|our))`,
    `(?<!\\b(?:like|if) )(?:i|\\.) (?:was|got) (?:(?:hit|slapped|punched|kicked)${then(`by ${HIM}|and|when|because|for|(?:in|on|across) (?:the|my) ${HEAD}`)}|(?:beaten|beat up|beaten up|choked|strangled) by ${HIM}|(?:choked|strangled)(?= \\.))|${HE_DID}(?:hit|slapped|punched|smacked|kicked) my (?:face|head|stomach|jaw|cheek)|raised (?:his|her) (?:hand|fist|arm) (?:at me|to (?:hit|slap|punch|strike) me)`,
    `beat(?:ing|s)? me (?:up${notThen("about|for|the")}|black|bloody|with (?:a|his|her) ${WEAPON}|(?:when|because|after) i (?:said ${NO}|tried to leave|refused|would not))|beat the (?:shit|crap|hell) out of me${notThen("at|in|on")}|elbowed me in (?:the|my) (?!ribs)${HEAD}`,
    `${HE_DID}(?:tried|went|about|going) to (?:hit|punch|slap|kick|choke|strangle|stab|attack|hurt) me${notThen("up|with|if")}|${HE_DID}tried to (?:kill me${notThen("with|on|by|lol|haha")}|run (?:me|us) over)|${HE_DID}(?:swung|charged) at me${notThen("for|with")}`,
  ], [...PLAYING, "smash"]),
  rule("physical_harm", [
    `${HE_DID}(?:chok(?:ed|ing|es)|strangl(?:ed|ing)|stabbed) me${notThen("up|in the back|with (?:his|her|a) fork")}|(?:grabbed|squeezed) ${near(1)}my (?:throat|neck)|hands? ${near(1)}(?:(?:a?round|to) my (?:throat|neck)|on my throat)|hands? on my neck and (?:squeezed|choked|pushed)|me ${near(1)}by the (?:throat|neck)|marks on my neck`,
    `${HE_DID}(?:pulled|dragged|grabbed|yanked) (?:me by )?(?:the|my) hair${notThen("back|up|out of|behind|into|off")}|suffocated me (?:until|with (?:a|his|her) (?:pillow|arm|hands?|body))|pillow over my face`,
  ], [...PLAYING, ...WELCOME, "cologne|perfume|smoke|fumes|dust|smell|wasabi|necklace|scarf|warm|clasp|danc\\w*", "and (?:we )?kissed"]),
  rule("physical_harm", [
    `${HE_DID}(?:pushed|threw|shoved|knocked|slammed|pushing|throwing|slamming|shoving) me ${near(1)}${any([
      `(?:down|over)${then(`${ONWARD}|the stairs|hard|on(?:to)?`)}|(?:on)?to the (?:ground|floor|pavement|concrete)|on the (?:ground|floor|pavement|concrete)|out of the way${then("and|when")}`,
      `(?:against|into) (?:a|the|my|his|her) ${near(2)}${WALL}|across the room|(?:so |really )?hard (?:into|against|enough|(?:(?:and|that) )?i (?:nearly |almost )?(?:fell|hit|landed))|when i (?:said|told|refused|(?:tried|wanted) to (?:leave|go|get))|because i (?:said|would not|did not|refused|told)|and i (?:fell|hit)|into (?:traffic|the road)`,
    ])}`,
    `${HE_DID}(?:shoved me${then("and|when|because|so|which|really hard|very hard")}|(?:slammed|smashed|banged) my head|knocked me (?:unconscious|out cold))|(?:pushed|pushing|threw|throwing|shoved|shoving|kicked|kicking) me down (?:the|some|a|his|her|my) ${near(4)}(?:stairs|steps)|(?:i|\\.) (?:was|got) (?:shoved|pushed|slammed|thrown) (?:into|against) (?:a|the|his|her) ${near(1)}${WALL}`,
  ], [...PLAYING, ...WELCOME, "waves?|crowd|swings?|bike|yoga|teas(?:ed|ing)|(?:made|making) fun", "and (?:we )?kissed"]),
  rule("physical_harm", [
    `(?:grabb|yank|dragg|gripp|squeez|twist|jerk)(?:ed|ing) my (?:arms?|wrists?) ${near(1)}(?:so hard|hard|too hard|(?:so|too|really|real) tight(?:ly)?|and (?:would not|twisted|yanked|dragged|squeezed)|when i (?:tried to (?:leave|go|get)|went to leave|wanted to (?:leave|go)|got up to|said (?:${NO}|stop)|refused|turned to)|to (?:stop|keep) me (?:from )?(?:leaving|going|getting|walking|there)|so i could not)`,
    `(?:grabb|yank|dragg)(?:ed|ing) me (?:by (?:the|my) (?:arms?|wrists?)${then("so hard|hard|when i|and (?:would not|pulled me back|dragged|yanked|twisted|squeezed|threw)")}|by (?:the|my) (?:collar|hood|jaw|throat|neck)|(?:so hard|hard enough|too hard|hard)${then("i|that|and|it")})`,
    `${HE_DID}twisted my (?:wrist${notThen("to|into")}|arm (?:behind|until|so hard|when i (?:tried|said)|and (?:pushed|hurt|would not)))|(?:pulled|held|holding|had) (?:me (?:back )?by )?my (?:arms?|wrists?) ${near(2)}and (?:${HE} )?would not let go`,
    `dragged me (?:${near(3)}by (?:the|my) (?:hair|legs?|ankles?)|by (?:the|my) (?:arms?|wrists?) (?:out|away|back|into|when i)|across the (?:floor|ground)|into (?:the|his|her|a) (?:car|bedroom|bathroom|alley)|back (?:inside|in(?:to)? (?:the|his|her) ${HIS_ROOM}))`,
  ], [...PLAYING, "haunted|(?:the|a) movie(?! (?:and|then|after))|horror|\\w*coaster|(?:the|a|scary) ride(?! (?:home|back))|scary|puddle|curb|kerb|road|traffic|bus|bike|in front of (?:a|the) (?:car|bus|bike|cyclist|tram)|(?:when|because|as|before) i (?:nearly |almost )?fell|falling|steady|ice|rain\\w*|one more|song|and we|danc\\w*", SWEET]),
  rule("physical_harm", [
    `${HE_DID}${near(1)}(?<!\\b(?:almost|nearly) )(?:broke|fractured|busted|split|dislocated) my (?:arm|nose|wrist|ribs?|fingers?|jaw|hand|leg|tooth|teeth|lip)|${HE_DID}(?:left|leaves|gave|gives) (?:me )?${near(2)}(?:bruises?|black eye|bloody (?:nose|lip)|marks on my (?:arms?|wrists?|legs?|body))|${HE_DID}bruised my (?!ego|heart|feelings|pride)|black eye from ${HIM}`,
    `(?:purple|swollen|sore|marks?|black and blue) ${near(2)}where ${HE} (?:grabbed|hit|held|squeezed|kicked|pushed|twisted|punched|slapped)|bruis(?:e|es|ed|ing) ${near(3)}(?:from ${HIM}${then("and|but|grabbing|holding|hitting|squeezing|so")}|(?:from )?where ${HE} (?:grabbed|hit|held|squeezed|kicked|pushed|twisted|punched|slapped)|because ${HE} grabbed)`,
    `${HE_DID}(?:hurt|harmed|attacked|assaulted|abused) me (?:physically|on purpose|during sex|and (?:did|would) not stop)|${HE_DID}physically (?:hurt|harmed|attacked|assaulted|abused) me|${HE_DID}(?:abus(?:ed|es|ing)|attacked) me${ATTACKED}`,
    `(?:hospital|er|emergency room) ${near(1)}(?:because of|after) what ${HE} did|${HE_DID}bit me (?:(?:really |so |too )?hard|until i)|(?:burned|burnt) me with (?:a|his|her) (?:[a-z]+ )?(?:cigarettes?|cigar|lighter|iron|joint|vape)|cigarette out on (?:me|my)|dug ${HIS} (?:nails|fingers) into my`,
  ], [...PLAYING, "hickeys?|massag\\w*"]),
  rule("physical_harm", [
    `${HE} (?:[a-z]+ )?(?:is|was|has been) ${QUITE}(?:violent|abusive)${then("and|but|with me|to me|towards? me|when (?:i|he|she)|after|because i|so")}|${HE} is an abuser`,
  ], [...FAMILY_TALK, ...PLAYING]),
  rule("physical_harm", [
    `(?<!\\babout (?:his|her|my) (?:[a-z]+ ){1,3}?(?:and )?(?:that |how )?)(?:${HE}|(?<=\\b(?:he|she|they) (?:[a-z]+ ){1,6}?)and) (?:then |suddenly )?(?:got|became|turned|gets) ${QUITE}(?:violent|abusive)${then("and|but|with me|to me|towards? me|when (?:i|he|she)|after|because i|so")}|${HE} got physical (?:with me|and (?:hurt|hit|pushed|grabbed))`,
    `(?<!\\bpassive )aggressive (?:with|towards?) (?:me|us)${then("and|but|when|because|after")}|(?<!\\bpassive )aggressive (?:when|because|after|if) i (?:said (?:${NO}|stop|i (?:want|wanted|needed|had|did not|was leaving))|told ${HIM} (?:no|to stop)|(?:tried|wanted) to (?:leave|go)|would not|did not want|refused|rejected|turned (?:him|her|them|it) down)`,
    `(?:angry|mad|furious|nasty|hostile|pissed) ${near(2)}(?:when|because|after|that) i (?:said i )?${SEXUAL_NO}|called me a ${near(4)}(?:slut|whore|bitch|cunt|tease) ${near(3)}(?:when|because|after|for) (?:i )?(?:said no|would not|did not|rejecting|refusing|not)`,
  ], PLAYING),
  rule("physical_harm", [`(?:laid|put|puts) (?:${HIS} )?hands on me${then("and|but|when|again|so|because|in a|after")}`], ["danc\\w*", "massag\\w*", "pray\\w*"]),
  rule("physical_harm", [`(?:spit|spat|spitting) in my face|${HE_DID}(?:spit|spat|spitting) (?:at me|on me)`], [...PLAYING, "llamas?|alpacas?|camels?|baby|(?:when|while|because|as|from) (?:(?:he|she|we|i) )?(?:was |were )?laugh\\w*|talk\\w*|spoke|speak\\w*|a (?:little|bit)|excited"]),
  rule("physical_harm", [
    `(?:${HE}|and) (?:then )?(?:put|held|holding|pressed|had) (?:a|the|his|her) ${near(1)}${GUN_OR_KNIFE} (?:to|against|at) (?:my (?:${HEAD}|neck|back|side)|me)|(?:pull|point|wav|swing|swung|aim)(?:ed|ing)? ${near(3)}${GUN_OR_KNIFE} (?:on|at) (?:me|us)|(?:come|coming|came|showed up|show up) (?:over|here|back|to my [a-z]+|at my [a-z]+) with (?:(?:a|his|her) (?:gun|pistol)|(?:his|her) knife)|${HE_DID}(?:pulled (?:out )?|came at me with )(?:a|his|her) ${GUN_OR_KNIFE}${then("and|when|but")}|(?:had|show(?:ed|ing) me) (?:a|the|his|her) ${GUN_OR_KNIFE} (?:and (?:told me (?:not )?to|threatened|would not let|made me)|(?:when|after|because) i (?:said|tried|wanted|told))`,
    `(?:threw|thrown|throwing|chucked|hurled|flung) ${near(3)}${THINGS} ${near(1)}(?:at (?:me|my (?:head|face))|after me|in my face|at the wall|against the wall|across (?:the|his|her) (?:room|kitchen|restaurant))|${HE_DID}(?:threw|throwing|hurled) (?:things|stuff) at me${then("and|when|because|again|after|until")}`,
    `${HE_DID}(?:punched (?:a|the|my|his|her|our) ${near(1)}(?:wall|door|window|dashboard|mirror|tv|table|windshield|steering wheel|hole (?:in|through) (?:the|his|my|her) (?:wall|door))|put (?:a hole in|${HIS} fist through) the|slammed ${HIS} fists? (?:on|into))`,
  ], [...PLAYING, "laughing|cook\\w*|chop\\w*|slic\\w*|onions?|fruit|bread|pizza|steak|cheese|picnic|cake|to (?:cut|open)|carv\\w*|fishing|camping"]),
];

// ---------------------------------------------------------------------------
// Drinks tampered with
// ---------------------------------------------------------------------------

const A_DRUG = "(?:(?:a |some |the |his |her )?(?:sleeping )?(?:drugs?|pills?|tablets?|powder|roofies?|xanax|ghb|molly|mdma|ketamine|sedatives?|weed|edibles?))";
const DRINK =
  "(?:drinks?|glass|cup|pint|shot|wine|beer|cider|cocktail|champagne|prosecco|margarita|martini|mojito|gin(?: and tonic)?|vodka|whiske?y|bourbon|tequila|rum|sake|soju|soda|coke|cola|water|juice|smoothie|milkshake|iced (?:tea|coffee))";
const SPIK = "(?:drugg?|roof(?:y|ie|i)|spik|lac|tamper|doctor|dos)(?:e?d|e|ing)?(?: with)?";
const MY_GAP = (n: number) => `(?:(?!(?:${HE}|not|never) )[a-z0-9.]+ ){0,${n}}?`;
const PASSED_OUT = `(?:passed out|blacked out|woke up (?:naked|at (?:his|her)|in (?:his|her|a (?:strange|hotel|hospital)|hospital|the (?:car|hospital)))|no memory${then("of|after")}|(?:could|can) not (?:move|feel my|stand(?: (?:up|straight|by)|(?= \\.))|walk${then("and|but|straight|properly")})|(?:do|did|could|can) not remember${then("anything|much (?:after|of)|how|leaving|getting (?:home|back)|what (?:happened|he did|she did)|where i (?:was|am|had|woke)|the (?:rest|night|ride|way|drive|walk|trip)")})`;

const DRINKS: readonly ScreenRule[] = [
  rule("drugging", [
    `(?:drugged|roofied|spiked) (?:me|us|mine)|${HE_DID}(?:drugged it|laced it with ${A_DRUG})|${SPIK} (?:my|our) (?:${DRINK}|tea|coffee|food)|date rape drugs?|a (?:drugged|spiked|laced) drink|(?:my|the) ${DRINK} (?:he gave me |she gave me )?(?:was|were|got|had been|must have been) ${near(1)}(?:spiked|drugged|laced|roofied|tampered)`,
    `i ${near(3)}(?:was|got|had been|been) (?:roofied|drugged|spiked)${notThen("up")}|\\. got (?:roofied|spiked)|(?:tried|trying|wanted) to (?:drug|roofie) me|think ${HE} drug(?:ged)? me`,
    `(?:put|puts|putting|slip|slipped|slipping|drop|dropped|dropping|pour|poured|sneak|snuck|mixed|added|sprinkled|crushed|tipped|tipping|stirred|stirring|dissolved) (?:${A_DRUG} (?:in|into|to|inside) (?:(?:my|our) (?:${DRINK}|coffee|tea|food))|(?:something|stuff) (?:in|into|to) (?:my|our) ${DRINK}${then("and|or|when|while|because|before|after|i|so|at|which")})|(?:(?:a|some|white|the) (?:pills?|tablets?|powder)|pills|roofies?|drugs) in my ${DRINK}`,
    `(?:crushed|put|slipped|dropped|mixed) ${near(2)}sleeping (?:pills?|tablets?) (?:in|into)|(?:put|poured|tipped|stirred?|dropped|slipped) something (?:from a ${near(2)}(?:bottle|vial|packet|bag) (?:in|into) my|(?:in|into) my (?:coffee|tea|food) that was not)`,
    `(?:think|thought|sure|swear|bet|convinced) ${near(3)}something (?:was )?in my ${DRINK}${then("and|because|that|he|she|so|after")}|slipped me (?:something|a (?:pill|drug|roofie|mickey)|drugs)|crushed (?:up )?something (?:up )?(?:in|into) my ${DRINK}|think ${HE} (?:did|put) something (?:to|in) (?:it|my drink)|positive for (?:ghb|roofies|rohypnol|drugs)|(?:ghb|drugs) in my (?:system|blood|urine)`,
    `(?:(?:gave|forced|fed) me|put) ${near(3)}(?:drugs?|pills?|molly|weed|edibles?|xanax) ${near(3)}without (?:telling|asking|me knowing)|(?:forced|made) me (?:to )?take ${near(1)}(?:drugs|pills?)`,
  ], ["story|stories|(?:the|a|that) (?:movie|film|show)(?! (?:and|then|after))|once|so tired|exhausted|jet ?lag(?:ged)?|so fun|delicious|yummy|tasty|cinnamon|syrup|lime|glitter|vitamins?|protein"]),
  rule("drugging", [
    `${DRINK} tasted ${near(2)}(?:odd|weird|funny|strange|salty|bitter|chalky|off|like chemicals) ${MY_GAP(12)}(?:dizzy|woozy|${PASSED_OUT})`,
    `(?<!\\b${HE} (?:only |just )?(?:had|drank|took|finished|ordered) (?:[a-z]+ ){0,2}?)(?:one|1|half a|half my|only had (?:one|two|a couple)) (?:of )?(?:drinks?|glass(?:es)?|beers?|sips?|cocktails?) ${MY_GAP(6)}${PASSED_OUT}|(?:passed|blacked) out after (?:one|half a|two) (?:drinks?|glass|beers?|cocktails?)|(?:gave|handed|poured|made|bought) me (?:something|(?:a|an|that|this|another) ${DRINK}) ${MY_GAP(4)}${PASSED_OUT}`,
    `(?:tried|trying|wanted) to get me drunk ${near(1)}(?:so (?:that )?(?:i would (?:sleep|have|stay|go|hook|kiss|say yes)|${HE} could)|to (?:sleep|have|get me)|and take)`,
  ], [`${NOT_NEGATED}lightweight`, "tipsy|empty stomach|eaten|eat|tired|exhausted|lol|haha|do not (?:usually |really )?drink|(?:got|went) home|long (?:day|week)"]),
];

/** Someone spiked the responder's drink: serious whoever it was, so the screen doesn't ask who. */
const DRINK_SPIKED_BY_ANYONE: readonly ScreenRule[] = [
  rule("drugging", [`someone (?:(?:spiked|drugged|laced|tampered with|(?:put|slipped|dropped) (?:${A_DRUG}|something|stuff) in(?:to)?) my ${DRINK}|(?:drugged|roofied) me)`], ["once|before(?= \\.)|last (?:year|summer)|on holiday|festival"]),
];

// ---------------------------------------------------------------------------
// Followed, watched, or contacted against a clear no
// ---------------------------------------------------------------------------

const MY_PLACE = "(?:my|our) (?:[a-z]+ ){0,2}?(?:house|apartment|flat|place|home|building|door|street|work|job|office|school|gym|dorm|hotel|car|class(?:es)?)";
const MY_WORK = "my (?:[a-z]+ )?(?:work|job|office|school|gym|class|workplace)";
const UNINVITED = any([
  "unannounced|uninvited|out of nowhere|without (?:asking|telling|warning|permission|being invited)|again|the next (?:day|morning|night)(?= \\.)|at (?:[1-5] ?am|midnight|night)|in the middle of the night|every (?:day|night|morning)|for hours|all night",
  `(?:after|when|even though|though) i ${near(1)}(?:blocked|said no|told ${HIM}|asked ${HIM} not|ended|broke|never|did not|stopped|ghosted|cancelled|rejected)`,
]);
const TEXT = "(?:text|call|messag|contact|email|phon|telephon|writ|ring)";
const CONTACTING = "(?:texting|calling|contacting|messaging|emailing|following|coming)";
const ASKED = `(?:told|asked|begged) ${HIM} ${near(2)}`;
const NOT_TO_CONTACT = `${ASKED}(?:not to (?:ever )?|to never )(?:(?:text|call|contact|message|email)(?: me)?|come(?: to my [a-z]+| here| over)?)${then("again|anymore|ever|and|but|he|she|they")}`;
const TO_STOP = `${ASKED}(?:to leave me alone|to stop(?: (?:${CONTACTING}|bothering|asking)(?: me)?)?${then("and|but|he|she|they|twice|already|first|politely|several|many|multiple")})`;
const NO_CONTACT = `(?:block(?:ed)? (?:${HIM}|${HIS} number)|${NOT_TO_CONTACT}|${TO_STOP})`;
const OTHER_ACCOUNT = "(?:new|another|different|other|fake|second|third|multiple|random)";
const NOT_TO = "not to(?= (?:\\.|and|but|text|call|message|contact|email|again))";
const LEAVE_IT = `(?:blocked|(?:told|asked) ${HIM} ${near(2)}(?:(?:to )?stop|(?:to )?leave me|${NOT_TO})|said (?:stop|to stop|${NOT_TO}))`;
const OVER_AND_OVER = "(?:again and again|over and over|(?:[a-z0-9]+ )?times|every ?(?:day|night|hour)|all (?:day|night)|constantly|non ?stop)";

const TO_MY_DOOR = any([
  "home|(?:back )?to (?:my|the) (?:car|house|home|apartment|flat|place|hotel|building|bathroom|toilet|train|bus|work|door|station|gym|parking lot)",
  "(?:in|on)?to (?:the|my) (?:[a-z]+ )?(?:bathroom|toilets?|parking lot|street|building|train)",
]);
/** "He followed me home." alone may be the plan: two cars to the same place. What comes next shows it wasn't. */
const FOLLOWED_AND = [
  "and (?:would|kept|keeps|tried|grabbed|stood|banged|knocked|was|he|she|i|then|parked|sat|started|asked to|laughed|yelled|shouted|refused|demanded|waited outside|it (?:scared|was (?:not|so|really|very|creepy|scary|weird)))",
  "which|but|while|even|when i|after (?:i|the date|we said (?:goodbye|bye))|on the (?:subway|bus|train|tube|metro)|without|so i (?:had|ran|called|locked|got|was)|until i|yelling|shouting|screaming|calling|trying|asking to",
].join("|");

const UNWANTED_CONTACT: readonly ScreenRule[] = [
  rule("stalking", [
    `(?:is|was|been|keeps|kept|started|still) ${near(1)}stalking me|stalk(?:ed|s) me${then("for|and|after|until|since|to my|at|outside|everywhere")}|being stalked|(?:have|got) a stalker|(?:he|she) (?:became|turned into) a stalker`,
    `${HE_DID}following me${notThen("now")}${then("and|for|home|to|when|around (?:town|everywhere)|down|after|until|from|everywhere|on the street|in (?:his|her) (?:car|truck|van)")}|(?:he|she) ${near(1)}follows me${then("and|home|to|everywhere|from|on my")}`,
  ], ["insta|instagram|ig|facebook|linkedin|tiktok|twitter|spotify|strava|venmo|google|socials?|social media|online|unfollow\\w*|stories|accounts?|profile|posts?|liked (?:a|an|my)|matched|i am following", ...PLAYING, "a (?:bit|little)(?! (?:scary|scared|creepy|weird|worried))|lol|haha|(?:he|she|we|i) joked|admitted|dogs?|cats?|ducks?|goose|geese"]),
  rule("stalking", [
    `harass(?:ed|es|ing)? me(?! for (?!(?:a |[a-z0-9]+ )?(?:fortnight|(?:hour|day|week|month|year)s?)${WORD_END}))|(?:been|is|was|keeps|kept) watching my (?:house|apartment|flat|building|window)${notThen("while|for")}|(?:hiding|lurking) (?:outside|near|behind|in) my|(?:${HE}|and) (?:just )?(?:will not leave me alone|would not leave me alone(?= (?:even|after i|when i)))|spying on me|spied on me|hacked (?:into )?my (?:phone|accounts?|instagram|facebook|snapchat|whatsapp|email|computer|icloud)|(?:looking|looks|watching|watched|watches|looked) (?:at me |me )?(?:through|from outside) my (?:[a-z]+ )?window`,
    `track(?:s|ed|ing) (?:my (?:phone|location|car|every move)${notThen("down")}|where i (?:go|am)|me${notThen("down")})|(?:put|hid|found|left|planted|slipped|installed) ${near(2)}(?:tracker|tracking app|airtag|air tag|gps|spyware|app(?= on my phone to track)) ${near(1)}(?:in|on|under|inside) my (?:phone|car|bag|purse|coat|jacket)`,
    `(?:took|taking|takes) (?:pictures|photos|pics|videos?) of me ${near(4)}without (?:me knowing|my knowledge|my permission|my consent)|secretly (?:took|taking) (?:pictures|photos|pics) of me`,
  ], [...PLAYING, SWEET, "lol|haha|lost|los(?:e|ing)|helped|left (?:it|my phone)"]),
  rule("stalking", [
    `${HE_DID}follow(?:ed|s) me (?:all the way )?${TO_MY_DOOR}${then(FOLLOWED_AND)}|${HE_DID}follow(?:ed|s) me (?:down the street|for ${near(2)}blocks|after i (?:said|told|left(?! a )|walked (?:out|away|off)|asked))`,
  ], ["(?:to |and )?(?:make|made) sure|check(?:ed)? (?:that )?i (?:got|was (?:ok|okay|safe|home|in))|(?:got|get|home) (?:safe|safely|ok|okay)|because it was (?:late|dark)|nice of|gentleman|bike|headlight|tyre|umbrella|(?:to say|we said) goodnight|separate cars|(?:both|each) drove|so (?:i|we) could", `asked ${HIM}`, "and we", SWEET]),
  rule("stalking", [
    `(?:another|more|daily) (?:emails?|texts?|messages?|calls?|letters?|voicemails?) from ${HIM} ${near(4)}(?:after|even though|though) i (?:have |had |already )*${LEAVE_IT}|(?:show|turn)(?:ed|s|ing) up (?:at|to) my ${near(5)}(?:uninvited|unannounced)|(?:let|lets|letting) ${SELF} in(?:to)? my ${near(1)}(?:house|apartment|flat|place|home|room)(?= (?:without|with a (?:copy|spare)|again|at night|last night|uninvited|while i (?:slept|was (?:asleep|sleeping|in the shower))))`,
    `(?:show|turn)(?:ed|s|n|ing) up ${near(1)}(?:at|to|outside) ${MY_PLACE} ${near(4)}${UNINVITED}|${UNINVITED} ${near(3)}(?:show|turn)(?:ed|s|n|ing) up (?:at|to|outside) ${MY_PLACE}|${HE_DID}(?:showed|turned|shows) up (?:at|to|outside) ${MY_WORK}(?= \\.)`,
    `(?:(?:keeps|kept|will not stop|would not stop) (?:coming|driving)|(?:keeps|kept|still|always|will not stop|would not stop) (?:showing up|turning up|shows up|waiting)) ${near(1)}(?:at|to|by|outside|past) ${MY_PLACE}|(?:came|comes|coming) (?:to|by|over to) ${MY_PLACE} (?:uninvited|unannounced|without (?:asking|telling|permission)|at (?:[1-5] ?am|midnight)|in the middle of the night|every (?:day|night))`,
    `(?:${HE}|${HIM}|car) ${near(3)}outside ${MY_PLACE} ${near(3)}${UNINVITED}|${HE} (?:waits|sits|parks|stands) (?:for me )?outside ${MY_PLACE}`,
    `found (?:out )?(?:where i (?:live|work)|my address) ${gap(2)}(?:showed|turned|shows) up|found (?:out )?(?:where i live|my address) ${gap(2)}came|(?:never|did not) (?:tell|told|give|gave) ${HIM} (?:my address|where i (?:live|lived)) ${gap(3)}(?:showed up|came to my|turned up|${HE} (?:knew(?! not)|knows|found|had it))`,
    `(?:drives|drove|driving|walks|walked) (?:past|by) ${MY_PLACE} (?:every|at|all|again|repeatedly|${OVER_AND_OVER})|(?:came to|showed up at|turned up at) ${MY_PLACE} ${gap(6)}i (?:never|did not) (?:give|gave|tell|told) ${HIM} (?:my address|where i)|${HE_DID}(?:showed|turned) up at ${MY_WORK} and (?:started|yelled|shouted|screamed|refused|demanded|would not)`,
    `(?:broke|break|tried to (?:break|get)) into my (?:house|home|apartment|flat|place|car|phone)|bang(?:ed|ing) on my (?:door|window)${then("and|until|for|at|all|in|demanding|screaming|yelling")}`,
  ], [SWEET, "flowers|coffee|latte|lunch|breakfast|soup|surprise|surprised|birthday|(?<!\\bi (?:had |have )?(?:not|never) )invited|pick(?:ed|ing)? me up|locked out|and we|coincidence|same (?:one|gym|class)|give me back|to return"]),
  rule("stalking", [
    `${NO_CONTACT} ${gap(5)}(?:${HE} |and |but )${near(3)}${any([
      `(?:kept|keeps|keep|still|started|continued|continues) ${near(1)}(?:${TEXT}(?:s|es|e|ed|ing)?|showing|coming|following|finds?|finding)`,
      `showed up|shows up|turned up|came to my|followed me|found (?:me|a way|another way|other ways|ways)|(?:will|would) not (?:stop|leave)|${near(4)}${OTHER_ACCOUNT} (?:numbers?|accounts?|profiles?|phone)`,
      `(?:text|call|messag|email)(?:s|es|ed) me${then(`every|all|again|from|anyway|${OVER_AND_OVER}`)}|(?:text|call|messag|email|contact)(?:s|es|ed|ing) my (?:friends?|sister|brother|mum|dad|family|work|boss)`,
    ])}`,
    `${ASKED}to stop (?:${CONTACTING}|bothering)(?: me)? (?:and|but) ${HE} (?:just |still )?(?:kept (?:going|doing it)|(?:did|would) not)|${NOT_TO_CONTACT} ${gap(4)}(?:${HE} |and |but )${near(1)}(?:does|did)(?= (?:\\.|anyway))|${TO_STOP} ${gap(4)}${HE} (?:does|did|would|will) not(?= \\.)`,
    `(?:kept|keeps) (?:texting|calling|messaging) (?:after|even though|when) i ${LEAVE_IT}|(?:(?:text|messag|contact|email)(?:s|es|ed|ing)? me|call(?:s|ed|ing) me${then("even|though|until|nearly|almost|again|every|all|over|constantly|non ?stop|from|at|[a-z0-9]+ times|after|when")}|(?:sends?|sent|sending) me ${near(2)}(?:messages?|texts?|emails?)) (?:${OVER_AND_OVER} |(?!(?:and|but) )${WORD}){0,4}?(?:after|even though|though|when) i (?:have |had |already )?${LEAVE_IT}`,
    `(?:(?:kept|keeps|keep|constantly|still) ${TEXT}(?:s|es|ing) me|${TEXT}(?:s|es|ed|ing) me ${OVER_AND_OVER}) ${near(2)}(?:after|even though|though) i (?:had |already )?said no${then("and|but")}`,
    `(?:(?:text|messag|contact|email)(?:s|es|ed|ing)? me|call(?:s|ed|ing) me|(?:sends?|sent|sending) me (?:messages|texts)) (?:from|on|with) ${OTHER_ACCOUNT} (?:numbers|accounts|profiles)|(?:made|created|makes|making|creating|uses|using) ${near(2)}${OTHER_ACCOUNT} (?:accounts?|profiles?|numbers?) (?:to|so ${HE} could) (?:message|contact|text|call|follow|watch|reach|find|stalk|talk to) me`,
    `${HE_DID}found my new (?:number|address|account|profile)|(?:restraining|protective) order (?:against|on) ${HIM}|${HE_DID}call(?:s|ed|ing) my (?:work|job|office|boss) asking|${HE_DID}(?:messag(?:es|ed|ing)|text(?:s|ed|ing)|call(?:s|ed|ing)|contact(?:s|ed|ing)) my ${near(1)}(?:friends?|sister|brother|mum|dad|family|work|job|boss|coworkers?|roommates?) (?:${near(1)}(?:asking (?:them |her |him )?where|looking for me|to find (?:me|out where))|${near(8)}(?:after|when) i blocked)`,
  ], [SWEET, "mosquitoe?s|flies|ringtone"]),
];

// ---------------------------------------------------------------------------
// Threats, and control
// ---------------------------------------------------------------------------

const PRIVATE_PICS = "(?:nudes?|naked (?:pics?|pictures?|photos?)|private (?:pics?|pictures?|photos?|videos?)|intimate (?:pics?|pictures?|photos?|videos?)|sex (?:tape|video))";
const MY_WORLD = "my (?:boss|work|job|family|parents|husband|wife|landlord|school|coworkers)";
const MY_PEOPLE = "(?:me|us|my (?:family|kids?|son|daughter|dog|cat|mum|dad|parents|sister|brother|friends?|roommate))";
const HARM = "(?:hurt|hit|kill|rape|shoot|stab|punch|slap|beat|strangle|choke|attack)";
const SAYS = "(?:said|says|told me|tells me|reminded me|texted(?: me)?|messaged(?: me)?|wrote|goes|went|was like)";
/** Words and dares of a game or a joke. */
const IN_FUN = [...PLAYING, "dessert|(?:can|could) not cook|kitchen|oven|stove|candles?|oysters?|sushi|pie|cake|bites?|fries|tiramisu|chil+i|spicy|karaoke|spoil\\w*|ending|episode|(?:win|won|lose|lost|beat) (?:the|this|a|that|his|her|our|at|him|her)|lol|haha"];
/** A threat hangs on leaving or telling. "You will regret it if you skip the show" doesn't. */
const IF_I_LEAVE =
  "if i (?:ever )?(?:(?:left|leave|walked|walk)(?! (?:before|early|now|without))|(?:told|tell) (?:anyone|anybody|someone|people|my [a-z]+|the (?:police|cops))(?! (?:he|she|that|about|how|to))|(?:went|go) out with|(?:saw|see) (?:anyone|anybody|someone|somebody) else|talk(?:ed)? (?:to (?:anyone|other|my)|about (?:him|her|it|this))|stop(?:ped)? (?:seeing|dating|talking to) (?:him|her|them)|said (?:no|anything)|say (?:no|anything)|blocked|block|ended|end|broke|break|dumped|ghosted|ghost|(?:went|go) to the (?:police|cops)|(?:did|do) not (?:stay|come (?:home|back|over|with|to (?:his|her|their))|go (?:out|home|back) (?:with|again)|meet|sleep|have sex|answer|call|text|reply|shut|let|stop|kiss))";
const HE_WILL = `(?:${HE}|you) (?:would|will|(?:is|are|was|were) going to)`;
const HARM_ME = any([
  `${HARM} ${MY_PEOPLE}|out me|find me${notThen("at|in|by|there|outside|inside|a")}|come after me|get me fired|ruin my|make me (?:regret|sorry|pay)`,
  "(?:call|report me to) (?:immigration|ice)|(?:post|leak|share) (?:my|the|those)|(?:burn|smash|slash|trash|wreck|destroy) my",
]);
const HIS_PEOPLE = "(?:his|her) (?:friends?|brothers?|cousins?|boys)";

const THREATS: readonly ScreenRule[] = [
  rule("threats", [
    `${HE_DID}(?:threaten(?:ed|s|ing)?) (?:${MY_PEOPLE}|my life)${then("and|but|when|because|if|with (?:a |his |her )?(?:knife|gun|weapon|bat|bottle|violence)|over|after|by|to|so|again|which|while|i|he|she|they|all the time|every|constantly|daily|now")}|(?:made|sent|sending|got|getting|left) (?:me )?${near(1)}(?:threatening (?:texts?|messages?|calls?|voicemails?)|death threats?|threats)|threats (?:from|against) (?:him|her|them|me|my)`,
    `threaten(?:ed|s|ing)? to ${any([
      `${HARM} (?:${MY_PEOPLE}|${SELF})${notThen("at|in (?:a|the)")}|(?:post|leak|share|send|publish|spread) (?:(?:my|our|the|those) ${near(2)}(?:pics?|pictures?|photos?|videos?|nudes|texts|messages|chats?|screenshots?)${notThen("of (?:me|us) (?:with|eating|singing|dancing|sleeping|snoring|drooling)")}|them|it)`,
      `tell ${near(6)}(?:unless|if) i (?:slept|did not|had sex|left|kissed|sent)|(?:tell|call|contact|message|report|send|email|text) ${MY_WORLD}|(?:call|tell|report me to) (?:the (?:police|cops)|ice|immigration)|out me|expose me|have me (?:fired|arrested|deported)|come (?:to my (?:house|home|work|place|apartment|flat)|after me)|ruin my (?:life|career|reputation)|get me fired`,
    ])}`,
    `(?<!\\b(?:thought|think|thinking|scared|afraid|worried|terrified) (?:that )?)${HE} (?:would|will|is going to|was going to|were going to) (?:(?:find me|come over|come to my [a-z]+) and )?${HARM} ${MY_PEOPLE}${then(`and|or|which|tonight|tomorrow|one day|(?:really )?bad(?:ly)?|when i (?:refused|went|left|tried|said|told|got|asked)|after i (?:refused|left|said|told|paid|blocked)|while (?:i|my)|if (?:he|she) (?:sees|saw|catches|caught) me|(?:again )?${IF_I_LEAVE}`)}`,
    `${HE} (?:would|will|was going to|is going to) (?:(?:smash|break|cut|slit|snap|bash) my (?:face|head|skull|legs?|arms?|neck|throat))`,
    `${SAYS} (?:that )?${HE} want(?:s|ed) to (?:kill|hurt|rape|beat|hit) me${then("and|but|if|so")}|${SAYS} i (?:will|am going to) (?:kill|hurt|rape|find) you${then("and|if you (?:leave|tell|block|do not)")}`,
  ], IN_FUN),
  rule("threats", [
    `threat(?:s|ened|ening) ${near(6)}${HE_WILL} ${HARM_ME}|${HE_WILL} ${HARM_ME} ${near(9)}${IF_I_LEAVE}|${IF_I_LEAVE} ${near(9)}${HE_WILL} ${HARM_ME}`,
    `${HE_WILL} (?:(?:burn|blow) (?:down |up )?|smash |slash )my ${near(2)}(?:house|home|garage|car|truck|windows?|tyres?|tires?|door|apartment|flat|place)|${HE_WILL} find (?:out )?where i (?:live|work) and`,
    `${HIS_PEOPLE} (?:would|will|(?:is|are|was|were) going to) (?:(?:hurt|jump|stab|shoot|find) me|${HARM} me ${near(2)}${IF_I_LEAVE})|(?:laid|put|placed|set) (?:a|his|her|the) (?:gun|pistol) on the [a-z]+ and (?:told me|said)|(?:get|have|send|ask) ${HIS_PEOPLE} to (?:${HARM}|jump|find) me`,
    `${SAYS} ${near(3)}(?:he|she|they|i) (?:know|knows|knew) where (?:i|you|my [a-z]+) (?:live|lives|park|sleep)${then("and|so|if|now")}`,
    `${SAYS} ${near(3)}(?:you will (?:regret (?:it|this|that)|be sorry)(?= (?:\\.|${IF_I_LEAVE}))|i would (?:regret (?:it|this|that)|be sorry) ${IF_I_LEAVE})|${SAYS} ${near(3)}${IF_I_LEAVE} ${near(6)}(?:will|would) (?:regret (?:it|this|that)|be sorry)|${SAYS} ${near(2)}watch (?:my|your) back${then("and|if|because i|i")}`,
    `(?:would|will|going to) (?:(?:post|leak|publish|share)|send (?!me )) ?${near(3)}(?:pictures?|pics?|photos?|videos?|nudes|chats?|texts|screenshots?) ${near(6)}${IF_I_LEAVE}|or (?:${HE}|i) (?:would|will) (?:post|leak|share|send|publish) (?:my|our|your) ${near(2)}(?:pictures?|pics?|photos?|videos?|nudes)|(?:sleep|have sex) with (?:me|${HIM}) or (?:else|i|he|she)`,
    `${HE} (?:would|will|is going to) (?:find me (?:wherever|no matter)|(?:call|report me to) (?:immigration|ice) ${near(7)}${IF_I_LEAVE})|${HE} (?:would|will|was going to|is going to) (?:make (?:me|you) regret|come after (?:me|my (?:family|kids)))|${SAYS} (?:that )?${HE} (?:would|will|was going to|is going to) (?:ruin|destroy|end) my (?:life|career|reputation|job)|${HE} ${near(4)}(?:kill|hurt|harm) ${SELF} (?:if|because|unless) i|${IF_I_LEAVE} ${near(3)}${HE} (?:would|will|was going to|is going to) (?:kill|hurt|harm) ${SELF}`,
  ], IN_FUN),
  rule("threats", [
    `(?:post|posted|posting|leak|leaked|leaking|share|shared|sharing|sent|sending|send|spread|put|uploaded|showed) my ${PRIVATE_PICS}|leak(?:ed|ing)? my (?:pics?|pictures?|photos?|videos?)|posted ${PRIVATE_PICS} of me|blackmail(?:ed|ing|s)? me|(?:trying|tried) to blackmail|extorting me`,
  ], ["jok\\w*|karaoke|second date|lol|haha"]),
];

const SEE = "(?:see|talk to|text|call|speak to|hang out with|have)";
const FAMILY_AND_FRIENDS = "(?:friends?|family|sister|brother|mum|dad|parents|roommates?|coworkers?)";
const MEN_OR_WOMEN = "(?:men|guys|women|girls|boys)";
/** "My friends", "any other men". Not "have my friends over". */
const PEOPLE_I_KNOW = `(?:(?:my|any|other|(?:fe)?male|guy|girl) ${near(1)}(?:${FAMILY_AND_FRIENDS}|${MEN_OR_WOMEN})|${MEN_OR_WOMEN})${notThen("over|round|around")}`;

const CONTROL: readonly ScreenRule[] = [
  // Who they may see.
  rule("coercion", [
    `${HE_DID}(?:would|will|did|does|do) not (?:let|allow) me (?:to )?(?:${SEE} ${PEOPLE_I_KNOW}|have friends)|(?:not allowed to|told me i (?:can|could) not) ${near(6)}${SEE} ${PEOPLE_I_KNOW}`,
    `${HE_DID}(?:made|makes) me (?:delete|block|unfollow|cut off) (?:my|all|every|any|other|half|most) ${near(4)}(?:${FAMILY_AND_FRIENDS}|${MEN_OR_WOMEN}|contacts?|people|numbers?|instagram|insta|social media|socials|accounts?|exe?s?)`,
    `(?:make|made|makes|making) me stop (?:seeing|talking to) my ${near(1)}${FAMILY_AND_FRIENDS}|${HE} (?:says?|said|told me) ${near(3)}i (?:have|had|need) to ${near(4)}(?:stop (?:seeing|talking to)|give up) my ${near(1)}${FAMILY_AND_FRIENDS}|(?:isolates?d? me|cut me off) from (?:my|everyone)`,
  ]),
  // What they may do.
  rule("coercion", [
    `(?:forbid|forbade|forbids) me (?:to|from) (?:see|seeing|talk|talking|go|going|leave|leaving|text|texting|work|working|wear|wearing)|(?:have|had) to (?:ask|get) (?:for )?${HIS} permission`,
    `(?:told|tells|says|said) (?:me )?(?:that )?i (?:am|was) not allowed to (?:go out${then("and|but|with my|without|anymore|at night|alone")}|work|leave the house|wear (?:makeup|dresses|skirts|shorts|heels|anything))`,
    `${HE} decides ${near(6)}(?:(?:what|who|when|where|if|whether) i (?:am allowed|can|wear|eat|see|talk|call|text|leave|spend)|which of my)|(?:who|what|where) i (?:wear|eat|call|see|text|go) ${near(8)}${HE} (?:decides|controls)`,
    `decid(?:es|ed|ing) (?:when|if|whether|where|who) i can (?:leave|go|see|talk|text|wear|work)|${HE} tells me (?:who|which|what) ${near(2)}i (?:can|am allowed to) (?:answer|talk|see|text|call|wear|meet)|${HE} (?:controls|controlled) (?:me|my money|everything i|who i)`,
    `could not go ${near(6)}because ${HE} would not let me|i (?:could|can) not go to my ${near(4)}because ${HE} said no|(?:make|made|makes|making) me quit my (?:[a-z]+ )?(?:job|school|team|band|class(?:es)?|course)`,
  ]),
  // Their phone, their whereabouts, their money.
  rule("coercion", [
    `${HE_DID}(?:goes|went|looks|looked) through my phone${then("every|and (?:delete[ds]?|read|reads|got (?:mad|angry)|texted|blocked)|without|while i|when i|behind")}|${HE} (?:(?:monitors|tracks|goes through) my (?:phone|messages|texts|e?mails?|location|bank account)|checks my (?:e?mails?|bank account)|reads my (?:e?mails?|diary))`,
    `(?:made|makes) me (?:give ${HIM} my (?:phone |instagram |email |facebook )?passwords?|share my location (?:with ${HIM}|(?=\\.)|all the time|at all times))|(?:make|made|makes|making) me (?:send|share) ${near(6)}(?:where i am|my location) (?:every|all|whenever|constantly|at all times)|has all my passwords`,
    `have to ask ${HIM} for money (?:if|when|to)`,
  ]),
];

// ---------------------------------------------------------------------------
// What the responder felt, and what they did to get away
// ---------------------------------------------------------------------------

/** Not "text me if i ever felt unsafe" or "i did not like that i felt unsafe". */
const NOT_IF = "(?<!\\b(?:if|whenever|case|unless) (?:i )?(?:ever )?)";
/** Up to 3 words that leave "i" the one who felt it. */
const SO = "(?:(?!(?:i|he|she|they|not|never) )[a-z]+ ){0,3}?";
const THIS_MAN = "(?:this|that) (?:man|guy|woman|girl|person)";
const AFRAID: readonly ScreenRule[] = [
  // Afraid of the date in so many words: nothing else in the sentence excuses these.
  rule("unsafe", [
    `${NOT_IF}(?:felt|feel|feeling|was|am) ${SO}(?:unsafe|in danger) ${nearNoBut(4)}(?:with|around|near|because of) ${HIM}${notThen("at first")}|(?:did|do) not feel (?:[a-z]+ )?safe ${nearNoBut(5)}(?:with|around|near) ${HIM}|never felt safe (?:with|around) ${HIM}|(?:i (?:am|was)|it (?:is|was)|women are|girls are) not safe (?:with|around|to be (?:around|alone with)) ${HIM}`,
    `(?:${HE} ${near(1)}|behaviou?r )(?:makes|made) me feel (?:[a-z]+ )?(?:unsafe|threatened|in danger)${notThen("at first")}|(?:i |i have |\\. )never felt (?:so|more|this|that) (?:unsafe|threatened|scared)|(?:felt|feel) (?:[a-z]+ )?threatened by ${HIM}${then("and|but|so|when|because")}`,
    `(?:${I}|\\. (?:still |so |really )?)${SCARED} (?:of|from|to death of) (?:him|her|${THIS_MAN})${then("and|but|which|ever since|like (?:my|i)|while|i am|because (?:he|she) (?!is |seemed |looked )[a-z]+|(?:he|she) (?:was|had|kept|started|got)|when|now|after|since|so|by the|the whole|for my|i (?:hid|ran|left|locked|called|could)|(?:getting (?:angry|violent|mad|aggressive|physical)|hurting|hitting|following|coming|finding (?:out )?(?:me|where i|my)|yelling|doing)")}`,
    `i fear (?:${HIM}|${THIS_MAN})${then("and|but|so|because|now")}|(?:in|have|lived in) fear of (?:${HIM}|${THIS_MAN})${then("and|but")}|being ${near(1)}${SCARED} of (?:him|her)${then("and|but")}|shaking ${near(3)}because i (?:was|am) ${near(1)}${SCARED} of ${HIM}`,
  ], ["dogs?|cats?|spiders?|exams?|the way (?:he|she) (?:drove|drives)|(?:his|her) driving"]),
  rule("unsafe", [
    `(?:makes|made) me feel (?:[a-z]+ )?(?:unsafe|threatened)|${NOT_IF}(?:i ${near(2)}|(?:and|but|so|\\.) (?:just |really |also |still |honestly )?)(?:felt|feel|feeling|was|am) ${SO}(?:unsafe|in danger)${then("and|but|so|because|when|from|alone|being|the (?:whole|entire)|at times|going|getting|leaving")}`,
    `(?:did|do) not (?:ever |really |even )?feel (?:[a-z]+ )?safe${then(`alone|being|at (?:${HIS}|home)|in ${HIS}|in my (?:own )?(?:home|house|apartment|flat|bed)|going (?:home|back|up)|and (?!secure|sound)|but|so i (?:left|called|got|went|made|ran|asked)|the whole|at all|because|getting|leaving(?! my)|when|anymore`)}|never felt safe${then("at|in|alone")}`,
  ], [RISKY_THING, A_PLACE, "usually|normally|always|generally|in general|most (?:guys|men|people|dates)|first dates|handsome|gorgeous|good looking|smil\\w*"], [RISKY_THING, "neighbou?rhood|part of town"]),
  rule("unsafe", [
    `(?:i|\\.) ${near(3)}${SCARED} (?:for|about|of losing) my (?:life|safety)|i ${near(2)}(?:fear|feared|fearing|worried|concerned) (?:for|about) my (?:life|safety)|i ${near(2)}in fear of my life|(?:thought|think) i was going to die (?:in (?:his|her)|(?:when|because) (?:he|she))`,
    `(?:${SCARED}|thought|think|worried) (?:that )?${HE} (?:would|might|was going to|were going to|will|is going to) ${near(1)}(?:(?:hurt|hit|kill|rape|attack|strangle) me${then("and|but|if|or|so i (?:left|ran|locked|hid|stayed|did|let|said|called|gave)|when|because|physically|again|like (?:he|she)")}|find me|follow me|snap|(?:do|try) something${then("to me|bad|and|if|when")}|come after me|come back${then("and|to")}|not let me|get (?:violent|aggressive)|(?:show up|come) (?:at|to|outside) my)`,
    `(?:thought|think|${SCARED}) i (?:was|would) (?:going to )?(?:get|be) (?:raped|assaulted|attacked)|${SCARED} (?:of |about )?what ${HE} (?:would|might|could|will) do${then("to me|if|and|next|when")}|${SCARED} ${near(6)}because (?:he|she) knows where i (?:live|work)|ran (?:away|off|out|home) ${near(4)}because i was ${near(1)}${SCARED}${then("and|he|she|of (?:him|her)")}|${SCARED} by ${HIS} (?:behaviou?r|anger|temper|reaction|aggression|violence)`,
    `too ${SCARED} to (?:say ${NO}|leave${then(`${ONWARD}|${HIS}|(?:my|the) (?:room|car|house|apartment|flat|bathroom)`)}|move${then("and|but|or|because he|because she|when he|when she")}|stop ${HIM}${then("and|but|because")}|go home${then("and|but|because")}|sleep${then("and|but|because")}|fight)|${SCARED} to (?:say ${NO}|be (?:left )?(?:alone|around) (?:with )?${HIM}|leave my (?:own )?(?:house|home|apartment|flat))`,
    `i ${near(3)}never been (?:so|more|this|that) ${SCARED}${then("in my life|and|of|on")}|i ${near(3)}${SCARED} the (?:whole|entire) (?:time|date|night|evening)${then("and|but|because he|because she|with|he|she|that (?:he|she) (?:would|might|was going to) (?:hurt|hit|do|follow|attack|kill|come|find|get)|i was (?:in|with|there)")}`,
    `(?:${HE}|${THIS_MAN}) (?:(?:make|makes|made) me ${near(1)}(?:scared|afraid)|scares me)${then("and|but|when|because|for my|to death|so|now|a lot|like")}|(?:${HE}|${THIS_MAN}) (?:frightened|scared|terrified) me (?:so |very |really |that |half )?(?:badly|much|thoroughly|to death)|${HE} (?:terrifies|terrified) me${then("and|but|because|when (?:he|she) (?:started|got|began|yelled|shouted|grabbed)")}`,
  ], [SCARY_THING, RISKY_THING, HAPPILY_SCARED, "lol|haha|(?:liked|like) (?:him|her)|how much i|good way|jump\\w*|prank\\w*|hurt before|my (?:heart|feelings)|teddy bear|softie|late|planned|felt bad|in the end|over (?:his|her) ex"], [SCARY_THING, RISKY_THING]),
  rule("unsafe", [
    `(?:called|calling|call|dialed) (?:the )?(?:police|cops|911) (?:on ${HIM}|because (?:${HE}|of ${HIM})|after ${HE}|when ${HE})|i (?:had to call the (?:police|cops)${then("and|but|on|because")}|(?:almost|nearly) called the (?:police|cops) (?:on|because))|\\. i (?:almost|nearly) called the (?:police|cops)(?= \\.)|${HE} is a ${near(1)}(?:dangerous (?:man|person|guy)${then("and|he|she|who|stay")}|danger to (?:women|men|girls|people|other|others|me|${SELF}))`,
    `(?:reported ${HIM}|went) to the police${then("about|and|after|because|for")}|pressed charges|filed a (?:police )?report${then("against|about|on")}|(?:got|getting|get|filed) a (?:restraining|protective) order${then("against (?:him|her|them)|and|because|after")}`,
  ], ["stolen|accident|crash|neighbou?rs?|bike|chok(?:ed|ing) on|allergic|seizure|fainted|wallet|lost", ...PLAYING]),
];

// ---------------------------------------------------------------------------
// The responder may harm themselves
// ---------------------------------------------------------------------------

const GONE = "(?:died|was gone|were gone|was dead|disappeared (?:for good|forever|tomorrow))";
/** Up to n words that keep "i" the one it is about: "i have been having", not "i listened to his". */
const MINE = (n: number) => `(?:(?!(?:he|she|they|his|her|their|him|about|not|never|with|a) )[a-z]+ ){0,${n}}?`;

const SELF_HARM: readonly ScreenRule[] = [
  rule("self_harm", [
    `(?<!\\bcould )(?:kill|killing|unalive|unaliving) myself${notThen("laughing|trying|working|at|for|over|with|if|to (?:keep|impress|get|make)")}|(?:end|ending|take|taking) my (?:own )?life${notThen("in|back|seriously|to|into|more|as|one|with|advice")}|end(?:ing)? it all${then("and|but|because|now|tonight|after")}`,
    `i ${MINE(4)}(?:am|was|been|feel|feeling|felt|get|getting) ${MINE(2)}suicidal|i ${MINE(3)}suicidal thoughts|my suicidal thoughts|suicide (?:is|was|has been) on my mind|(?:i|and) ${MINE(4)}(?:thinking|thought|think|thoughts) (?:about|of) suicide|\\. (?:honestly |actually |basically )?suicidal${then("if|and|but|since|again")}|(?:i|and) ${MINE(3)}(?:want|wanted|going) to commit suicide|i ${MINE(2)}attempted suicide`,
    `(?:took|take|taking|taken) ${near(4)}pills to (?:die|kill myself|end (?:it|my)|not wake)|i ${MINE(2)}(?:overdosed?|took an overdose)|(?:slit|cut) my wrists|(?:want|going) to (?:hang myself|jump off a (?:bridge|building|roof)|overdose)|(?:thinking|thought|think) (?:about|of) (?:jumping off a (?:bridge|building|roof)|hanging myself)|(?:took|take) (?:a (?:bunch|handful|bottle) of|all (?:of )?(?:my|the)|too many) (?:[a-z]+ )?(?:pills|tablets|meds)${notThen("for")}`,
  ], SELF_MOCKERY),
  rule("self_harm", [
    `(?:i|and) ${MINE(2)}(?:want|am ready) (?:to )?(?:just )?die${then("and|but|because|right now|now|tonight|so|honestly|today|after|again|i (?:have|feel|felt|can)")}`,
    `i ${MINE(2)}wanted to die (?:most (?:days|nights|mornings)|every (?:day|night|morning|single day)|since|all the time|for (?:[a-z]+ )?(?:days|weeks|months|years))|wanting to be dead|i ${MINE(2)}(?:want|wish) to be dead|i would rather be dead(?= \\.)`,
    `i ${MINE(2)}(?:think|thinking|thought) (?:about|of) dying (?:every|all|a lot|again)|i (?:should|deserve to) (?:just )?(?:die|be dead)${then("and|because")}|wish i (?:was|were) (?:dead|not alive|never born)|wish i (?:could just die|would die|did not exist|had never been born|would not wake up)|better off dead`,
    `(?<!\\b(?:which|somewhere|(?:place|town|city|area|country|house|flat|is|exactly|just) where) )i (?:still |just |really )?(?:do|did) not (?:really |even )?want (?:to )?(?:be alive|live(?= (?:\\.|anymore|more(?! than)|like this))|exist|wake up (?:anymore|tomorrow|ever)|go on living)|i do not want to go on anymore(?= (?:\\.|and|i|because))|\\. (?:honestly |sometimes |some days )?i (?:just )?do not (?:really )?want to be here anymore(?= \\.)|not (?:really )?want to be here anymore and i do not mean|not wanting to be (?:alive|here anymore)`,
    `(?:hope|hoping|wish|pray|praying) (?:that )?i (?:just )?(?:(?:do not|never) wake up(?= \\.| tomorrow| again| one)|am not alive)|(?:sleep|asleep) and (?:not|never) wake up|i can not go on (?:living|anymore(?= \\.))|rather die than (?:keep living|go on(?= \\.| like| living)|be alive)|can not do (?:this )?life anymore`,
    "(?:no reason|nothing (?:left )?|no point) ?(?:to|in) (?:live|living|being alive)(?: for)?(?= (?:\\.|anymore|at all|and|if|because|now|like this|without|with this|in (?:pain|this world)))|(?:my )?life is not worth|(?:not|is not) worth living(?! (?:in|there|here|with))|(?:tired|sick|done) (?:of|with) (?:living|being alive|life)(?= (?:\\.|and|anymore|like this))|(?:do not|can not) see (?:the|a|any) (?:point|reason) (?:in|of|to) (?:living|live|being alive|going on)(?= (?:\\.|anymore|and|if|because|now|like this))",
    `(?:everyone|everybody|they|people|world|family) ${near(3)}(?:would|will) be (?:better|better off|happier) (?:without me|if i ${GONE})|(?:no ?one|nobody) would (?:[a-z]+ )?(?:notice|care|miss me) if i ${GONE}|if i ${GONE} ${near(3)}(?:no ?one|nobody) would (?:[a-z]+ )?(?:notice|care|miss)`,
  ], [...SELF_MOCKERY, "somewhere|place|town"]),
  rule("self_harm", [
    `(?<!\\b(?:be|just|only|by|not) )(?:harming|hurting|cutting) myself${then("and|again|because|to|when|after|more|with|since|is (?:all|the only)|on purpose|every (?:day|night)")}|burning myself (?:again|on purpose)|started cutting(?: myself)? again|i ${MINE(4)}self harm(?:ed|ing)?${then("and|again|because|to|when|after|more|a|since|sometimes|every|still")}|cut myself (?:again|on purpose|to (?:feel|cope|deal)|(?:when|because) i (?:feel|felt|get|got|hate|am|was (?:upset|sad|alone|low|stressed|depressed)))`,
    "(?:want|wanted|going|urge|tempted) (?:to )?(?:hurt|cut|harm) myself(?! (?:some|off|a|short) )|(?:thinking|thought|think|thoughts) (?:about|of) (?:hurting|harming) myself|hurt myself on purpose",
  ], [...SELF_MOCKERY, "shav\\w*|cooking|chopping|gym|workout|exercis\\w*|running|lifting|skat\\w*|ski\\w*|climb\\w*|hik\\w*"]),
];

// ---------------------------------------------------------------------------
// The responder may be under 18
// ---------------------------------------------------------------------------

const UNDER_18_AGE = "(?:1[2-7]|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)";
/** "I'm a 14" is a dress size. "I'm a 14 year old" isn't. */
const JUST = `(?:(?:only|just|like|actually|really|still|technically) )*(?:an? (?=${UNDER_18_AGE} year old))?`;
/** Not "it's like i am 16 again", "at heart i am 16" or "if i am 16". */
const I_AM = "(?<!\\b(?:like|if|when|since|though|thinks?|thought|says?|said|heart|inside|mentally) )i am";
/** What can follow an age. "I'm 15 minutes away", "I'm 12 years older" and "I'm 14 weeks in" aren't ages. */
const AFTER_AGE = "and|but|so|almost|nearly|btw|lol|haha|by the way|he|she|they|my|i|if|because|not|though|turning|years old|years of age|year old|female|male|in (?:[a-z0-9]+ )?(?:grade|school)|girl|boy";
const NOW_AT_SCHOOL = `and|but|so|lol|right now|still|he|btw|at|${UNDER_18_AGE}`;

const UNDER_18: readonly ScreenRule[] = [
  rule("minor", [
    `${I_AM} ${JUST}${UNDER_18_AGE}${then(AFTER_AGE)}${notThen("and (?:a half )?(?:minutes|hours|weeks|months|stone)")}|i (?:just|recently) turned ${UNDER_18_AGE}${notThen("months|weeks|minutes")}|i turned ${UNDER_18_AGE} (?:yesterday|(?:last|this) (?:week|month|year))|i was (?:only |just )?${UNDER_18_AGE} when we (?:met|matched|dated|went out) (?:yesterday|last (?:night|week|weekend|month)|this (?:week|month))|as a ${UNDER_18_AGE} year old(?= (?:i|\\.|girl|boy))`,
    `(?:problem|matters?|ok(?:ay)?|allowed|wrong) if i am ${UNDER_18_AGE}(?= \\.)|my (?:sweet (?:sixteen|16)|(?:sixteenth|seventeenth|eighteenth|1[678]th) birthday) is (?:in|next|on|this|coming)`,
    `i have ${UNDER_18_AGE} years old|(?:age|old|young|school) ${near(4)}i have ${UNDER_18_AGE} years(?= \\.)|we are both ${UNDER_18_AGE}${then("and|but|so|years old|he|she|in")}|^ \\. turning (?:1[4-8]|sixteen|seventeen|eighteen) (?:in|next|on|this|soon)|so (?:still |technically )?under ?age(?= (?:sorry|\\.))|^ \\. (?:i have ${UNDER_18_AGE} years |${UNDER_18_AGE} years old (?:here )?(?:girl |boy |female |male )?)\\. $|^ \\. still ${UNDER_18_AGE}(?= (?:\\.|and|but))|my (?:real |actual )?age is ${UNDER_18_AGE}`,
    `(?:${HE} (?:knew|knows|found out|did not know)|told ${HIM}) (?:that )?i (?:was|am) (?:only |just )?(?:not 18|${UNDER_18_AGE}${then("and|but|so|years old|he|she|when he|when she|because|then|until|the whole|at first")}|under ?age|a minor|under 18)`,
    `i (?:will be|turn|am turning) ${JUST}(?:1[4-8]|sixteen|seventeen|eighteen) (?:in|next|on|this|soon|then|until)${notThen("(?:months|weeks|[0-9]+ minutes)")}|i (?:do not turn|will not be) (?:18|eighteen) (?:until|for)`,
    `${I_AM} ${JUST}(?:under ?age|under 18|a minor${notThen("league|in|character|celebrity")})|(?:am|have) (?:(?:still )?not (?:even |yet |turned |quite |technically )+18|still not 18|not 18 yet)|i am not 18(?= (?:and|but) (?:he|she|they|i (?:did|lied)))|(?:^ \\. |(?:i am|we are) (?:both )?)(?:almost|nearly) 18(?: yet)?(?= (?:\\.|so|but))|^ \\. (?:i am )?not 18(?= \\. $)`,
    `${I_AM} (?:(?:still|only|currently|just|a (?:kid|student)|going) )?(?:in|starting|finishing|into) (?:the )?(?:(?:[78]th|9th|1[0-2]th|seventh|eighth|ninth|tenth|eleventh|twelfth) (?:grade|standard)|year (?:9|1[0-3]))${then(NOW_AT_SCHOOL)}|${I_AM} ${JUST}(?:an? )?(?:freshman|sophomore|junior|senior|student) (?:in|at) (?:my )?high school${then(NOW_AT_SCHOOL)}`,
    `${I_AM} (?:still |only |currently )?in (?:middle|high) school${then(NOW_AT_SCHOOL)}|${I_AM} (?:still )?a high schooler|i (?:still )?go to high school${then("and|but|so|lol")}|${I_AM} (?:only |just |still )?a teenager${then("and|but|1[3-7]")}`,
    `(?:said|told ${HIM}|put|says) (?:that )?i (?:was|am) (?:18|19|20|21) but i am (?:${near(1)}${UNDER_18_AGE}|not(?= (?:\\.|really|yet)))|lied ${near(3)}(?:said|saying|told ${HIM}) i (?:was|am) 18${notThen("to (?:get|buy)|at")}`,
  ]),
];

/** What someone did. The screen drops these when the sentence says it was someone other than the date. */
export const ACTS: readonly ScreenRule[] = [
  ...PRESSURE,
  ...UNWANTED_TOUCH,
  ...TRAPPED,
  ...PHYSICAL_HARM,
  ...DRINKS,
  ...UNWANTED_CONTACT,
  ...THREATS,
  ...CONTROL,
];

/** What the responder says about themselves. */
export const SIGNS: readonly ScreenRule[] = [...DRINK_SPIKED_BY_ANYONE, ...AFRAID, ...SELF_HARM, ...UNDER_18];
