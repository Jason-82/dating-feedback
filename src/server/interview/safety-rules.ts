/**
 * The phrases behind the keyword safety screen (safety-screen.ts), over answers that safety-words.ts
 * has put into one spelling ("he would not let me leave", " . " at each sentence end).
 *
 * Plain statements only: "he hit me", "i said no and he kept going". The AI reads every answer too,
 * and it weighs whatever can be read two ways. A wrong match here ends someone's chat, keeps their
 * answers out of reports and puts an innocent person in front of a moderator, so a phrase belongs in
 * this file only if hardly anyone would write it about a harmless date. When in doubt, leave it out;
 * when a phrase has a harmless reading too, say what has to follow it ("scared of him and", not
 * "scared of him finding me boring") before listing what excuses it.
 * "Kept texting me", "kept touching my arm" and "came on too strong" stay out for another reason:
 * they are ordinary feedback, with lines of their own in the report (src/lib/taxonomy.ts).
 *
 * The screen itself drops a match that is denied ("he never hit me"), about another time, or about
 * someone else, and it cuts out what he said ("he said it was fun") before it looks for an excuse.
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
  "last (?:night|week|weekend|month|time)|yesterday|(?:that|this) (?:night|evening|day|time)|on (?:our|the|that|my) (?:[a-z]+ )?date|on (?:the|our|my) (?:way|walk|drive|ride) (?:home|back|there)|(?:on )?(?:mon|tues|wednes|thurs|fri|satur|sun)day",
  "(?:in|outside|at) (?:his|her|their|my|the) (?:car|truck|place|house|apartment|flat|room|bed|bar|club|restaurant|hotel|street|parking lot|car park|end)|right there|by the end(?: of (?:it|(?:the|our) (?:night|evening|date)))?|more than once|for no reason|out of nowhere",
  "honestly|seriously|literally|tbh|ngl|please|now|today|tonight|lately|recently|unfortunately|sadly|repeatedly|constantly|i (?:am|was) (?:not (?:joking|kidding|exaggerating)|serious|(?:so |really )?(?:scared|terrified))",
]);
/** What comes next is one of these, when or where it happened, or the end of the sentence. */
const then = (words: string) => `(?= (?:\\.|(?:${words}|${WHEN_WHERE})${WORD_END}))`;
/** What comes next is one of these, or the end of the sentence. */
const thenOnly = (words: string) => `(?= (?:\\.|(?:${words})${WORD_END}))`;
/** What comes next is none of these. */
const notThen = (words: string) => `(?! (?:${words})${WORD_END})`;
/** How a sentence goes on once a statement is complete. */
const ONWARD = "and|but|or|so|until|even|though|after|when|while|because|anyway|again|at all|he|she|they|i|then|which";

const HE = "(?:he|she|they)";
const HIM = "(?:him|her|them)";
const HIS = "(?:his|her|their)";
const SELF = "(?:himself|herself|themselves|themself)";
/** "I", then up to 3 words that don't bring in someone else or make it a might-have-been. */
const I = "i (?:(?!(?:he|she|they|it|we|you|not|never|(?:would|should|could|might) have) )[a-z]+ ){0,3}?";
const ADVERBS = "(?:(?:just|still|then|already|like|actually|literally|also|even|once|suddenly|basically|would|is|was|has|had|been|started|kept|keeps|physically|straight up|would not stop) ){0,3}?";
const THIS_MAN = "(?:the|this|that) (?:guy|man|dude|bloke|girl|woman|lady)";
/** Who did it: "he", "my date", or "and" and "then" after one of them. Not "jet lag" or "the sun", which hit people too. */
const WHO = any([
  "he|she|they|you|him|them|who|(?<=\\b(?:saw|watched|heard|caught) )her",
  `my (?:(?!(?:last|previous|first|other|next|worst|best) )[a-z]+ )?date|dude|${THIS_MAN}|(?:his|her) (?:friend|mate|buddy|brother|cousin|roommate|flatmate)`,
  "(?<=\\b(?:he|she|they|him|date|guy|man|woman|girl) (?:[a-z0-9]+ ){1,12}?)(?:and|then)",
]);
/** People drop the "he" at the start of a sentence: "Slapped me when I said no." */
const HE_DID = `(?:${WHO}|\\.) ${ADVERBS}`;
/** Before "my arm" or "my phone" the "he" has to be there: "Broke my arm in May" is about the writer. */
const HE_HIMSELF = `${WHO} ${ADVERBS}`;
const SCARED = "(?:scared|afraid|terrified|frightened|petrified)";
const CLOTHES = "(?:clothes|top|shirt|blouse|skirt|dress|bra|pants|trousers|jeans|shorts|leggings|tights|underwear|panties|knickers)";
const UNDRESS_ME = `(?:tak(?:e|ing) (?:off my ${CLOTHES}|my ${CLOTHES} off)|get my ${CLOTHES} off)`;
/** "Even though i said no", "after i said no". */
const EVEN_THOUGH = "(?:even though|though|although|even when|even after|when|after|while)";

// ---------------------------------------------------------------------------
// What makes the same words harmless
// ---------------------------------------------------------------------------

const NOT_NEGATED = "(?<!\\b(?:not|never|no|without|hardly) (?:[a-z]+ ){0,2}?)";
const NICE = "(?:hot|sexy|amazing|great|perfect|romantic|electric|nice|fun|funny|hilarious|cute|sweet|adorable|incredible|lovely|thoughtful|kind|magical|beautiful)";
/** A verdict on what he did, not on the bar or on how he seemed: "it was sweet", "so cute", "sweet of him". */
const IT_WAS_NICE = [
  `${NOT_NEGATED}(?:it|which|that) (?:was|is|felt) (?:(?!(?:not|never|a|an|the|my|his|her) )[a-z]+ ){0,2}?${NICE}(?! (?:[a-z]+ )?(?:until|but|at first|then|and then))`,
  `${NOT_NEGATED}(?<!\\b(?:seem|seems|seemed|look|looked|was|is|be|been|being|acted) )(?:so|how|super|kind of|really|very) ${NICE}|${NICE} of ${HIM}|bless (?:him|her|them)|sweetest|swoon`,
];
/** They laughed about it, and nothing followed. "I laughed nervously" and "we laughed and then he hit me" don't count. */
const LAUGHED = "(?<!\\bbecause )(?:i|we) (?:(?!(?:nervously|awkwardly) )[a-z]+ ){0,3}?(?:laughed|laughing|giggling|cracked up)(?! (?:it off|nervously|awkwardly|because i (?:did|was)|(?:[a-z0-9]+ ){0,5}?(?:then|but|until|suddenly|and (?:he|she))))|(?:with|from) laughter|crying laughing|tears laughing|(?:made|making|had) me laugh\\w*|lol|haha|lmao";
/** A game, a sport or an accident. */
const PLAYING = [
  `${NOT_NEGATED}(?:accident|accidentally|by mistake|playful|playfully|joking|jokingly|as a joke)|in (?:his|her) sleep|snor\\w*|sneez\\w*`,
  "(?:he|she|we|(?:when|because|as|before) i) (?:slipped|tripped)(?= (?:\\.|and|on|over|off|in the|at|while|when) )|ball|frisbee|racket|controller|elbow|(?:pillow|snowball|water balloon|food) fight|snowballs?|pillows?",
  "bumper cars|dodgeball|paintball|laser (?:tag|quest)|sparring|wrestling|boxing|judo|karate|jiu ?jitsu|bjj|kickboxing|(?:self defense|martial arts|spin|gym|dance) class|mosh pit|dungeons|campaign",
  "skating|skiing|sledding|surfing|bowling|golf|trampoline|(?:play(?:s|ed|ing)?|during|doing|did|in|at) (?:[a-z]+ )?(?:yoga|hockey|soccer|football|basketball|volleyball|rugby|tennis|badminton|squash|pool|darts|chess|poker|scrabble|monopoly|cards|games?|fifa|mario kart|call of duty)",
  "ping pong|(?:video|board|card) games?",
];
/** Touch that was wanted. */
const WELCOME = [
  ...IT_WAS_NICE,
  `${NOT_NEGATED}(?:loved|liked|enjoyed|wanted) (?:it|that|every)|${NOT_NEGATED}(?:into it|so hot|so ready|mutual|loving it|tender|melted|electric|yes please|how i like|like i like)|(?:no|zero) complaints|not complaining|did not mind|all over each other|(?:ten|10) out of (?:ten|10)|mak\\w* love|slow danc\\w*|i asked ${HIM} to|i (?:kissed|touched|grabbed) (?:${HIM} back|his|hers)`,
  `(?:while|when|as) we (?:were )?(?:kissing|kissed|dancing|making out)(?! ${near(4)}(?:hated|disgust\\w*|did not|screamed|yelled|pushed|told|slapped|froze|ran|left|cried))|and we kissed|${LAUGHED}`,
];
/** Touch that only came too early, which is ordinary feedback. */
const TOO_FAST = ["(?<!\\bleft (?:a |way )?)(?:too|bit|little|way) (?:fast|soon|quick|quickly|early|forward)|a (?:bit|little) (?:too )?much|not ready yet"];
/** A film, a ride or an animal: scary, whoever the date was. */
const SCARY_THING =
  "(?<!\\bafter (?:the|a) )(?:movies?|films?)(?! (?:and (?:then|after)|then|after|was over|ended|finished))|cinema|theat(?:er|re)|horror|haunted|maze|ghosts?|clowns?|jump ?scares?|popped out|scary (?:part|bit|scene|movie|film)s?|spiders?|snakes?|wasps?|bees?|cats?|dogs?|exam|interview|surgery|dentist";
const RISKY_THING =
  "\\w*coasters?|rides?(?! (?:home|back))|climb\\w*|abseil\\w*|glass floor|heights|escape room|skydiv\\w*|zip ?lin\\w*|ferris wheel|motorcycle|motorbike|tandem|scooter|karts?|storm|turbulence|flying|plane|boat|driver|(?:his|her|bad|fast|reckless) driving|(?:he|she) (?:drove|drives)(?! (?:me|us|home|off|away|drunk))|dance ?floor|wings|curry|spic\\w*|chil+i";
/** A place or its people felt unsafe, not the date. */
const A_PLACE =
  "area|neighbou?rhood|part of town|subway|streets?|alley|crowd|crowds|city|roads?|bridge|parking lot was|car park was|weather|traffic|ice|snow|rain|bus|train|taxi|driver|so (?:he|she) (?:walked|waited|drove|came|stayed|held|got|called|booked|gave|offered|swapped)|so i (?:rang|called|texted|phoned) (?:him|her)|could tell (?:that )?i|got me out|stayed on the phone|stairs|heels|strangers?|some (?:[a-z]+ )?(?:guys?|men|man|people|kids|teens|teenagers)|(?:drunk|other|loud) (?:guys?|men|man|people)";

// ---------------------------------------------------------------------------
// A no that wasn't taken, and pressure into something physical
// ---------------------------------------------------------------------------

const SEX_WITH_ME = "(?:had sex with|slept with|fucked|undressed|fingered|licked) me";
const HIS_ROOM = "(?:car|truck|van|taxi|cab|uber|flat|apartment|house|place|home|room|bedroom|bathroom|basement|hotel room|building)";
const HOME_WITH_HIM = `(?:go|going|come|coming) (?:(?:(?:back|home|up|over|inside|upstairs) )+with ${HIM}|(?:(?:back|home|up|over) )*to (?:(?:${HIS}|the) (?:place|apartment|flat|house|room|bedroom|car|hotel|bed)|(?:his|hers|theirs)${then(`and|but|said|after|when|because|about|would|${HE}`)}))`;
const INTIMACY = any([
  `(?:have|having|for) sex|sex|(?:sleep|sleeping|hook up|hooking up|make out|making out) with ${HIM}|making out|(?:kiss|kissing|touch|touching) ${HIM}|undress\\w*|${UNDRESS_ME}`,
  `${HOME_WITH_HIM}|get in(?:to)? (?:his|her) (?:car|bed)|stay(?:ing)? (?:the night|over|with ${HIM})`,
  `let(?:ting)? ${HIM} (?:in|come (?:up|in|inside|over)|stay|touch|kiss)|(?:do|doing) (?:it|things|stuff|more|sexual)${then("and|but|with him|with her|(?:that )?i (?:did|was) not|than|things|acts|stuff")}|send(?:ing)? ${near(2)}(?:nudes|naked)|giv(?:e|ing) ${HIM} (?:head|oral|a (?:hand|blow) ?job)|oral|anal`,
]);

/** The no answered something harmless: "he asked for my number, i said no", "he asked if i was cold, i said no". Goes right after the no. */
const PHYSICAL = "kiss\\w*|touch\\w*|sex\\w*|sleep\\w*|bed|undress\\w*|clothes|naked|nudes?|anal|oral|cuddl\\w*|making|make|further|finger\\w*|thighs?|waist|closer|stay\\w*|more|come up|go home with|hotel|upstairs";
const NOT_ABOUT_THAT = `(?<!\\b(?:ask|offer|invit|suggest|insist|want|order|hint|begg|hop|push|try|plan)(?:ed|ing|s)? (?:(?!(?:and|but|then|said|told|${PHYSICAL}) )[a-z0-9]+ ){1,10}?(?:(?:\\.|and|so|but) )?i (?:(?!(?:${PHYSICAL}) )[a-z]+ ){0,4}?(?:no|stop|not to)(?: thanks?(?: you)?)?)`;

const HARD_NO = "multiple|several|many|repeatedly|clearly|twice|over|about|(?:like |at least )?[a-z0-9]+ times";
/** A bare no: "no and", "no." or "no to sex", but not "no peanuts" or "no to dessert". */
const NO = `(?:no(?: thanks?(?: you)?)?${then(`${ONWARD}|${HARD_NO}|to (?:${HIM}|that|it|sex|a kiss|kissing|sleeping|having sex|${HOME_WITH_HIM})`)}|do not${thenOnly("and|but")})`;
const TOUCHING = `(?:(?:touching|kissing|grabbing|groping|rubbing|undressing|hurting|choking|hitting|licking|biting)(?: (?:me|my)|${thenOnly("and|anyway|even|after|when|until")})|fingering me|climbing on (?:me|top)|(?:pushing|pulling) (?:me|my(?! leg ))|putting ${HIS} (?:hands?|fingers?))`;
const STOP = `(?<!\\b(?:my|the|a|next|bus|train|tram) )(?:to )?(?:stop|quit)(?! and (?:ask|get(?! (?:off|away|out) )|look|catch|grab|have|eat|check|help|smell|see|turn|wait|talk|listen|think) )${then(`${ONWARD}|${HARD_NO}|it|that|trying|doing (?:it|that)|${TOUCHING}`)}`;
/** "I did not want to" on its own, or something physical. Not "i did not want to talk about my ex". */
const DID_NOT_WANT = `(?:did|do) not want (?:it|that|sex|${HIM} to${then("and|but|touch|kiss")}|to${then(any([
  "and|but|so|anymore|he|she|they|kiss|touch|cuddle|make out|have (?:unprotected )?sex|hook up|undress|keep going|continue|carry on|be (?:touched|kissed|choked|filmed|tied|held)|do (?:it|that|more|stuff|anything(?: (?:sexual|physical|more|with|and|but)))|sleep (?:with|there|together)",
  `come (?:up|in|inside|upstairs)|lie down|share a bed|go (?:down on|through with)|lose my|stay(?: over| the night| with ${HIM})?(?: (?:and|but))|(?:go|take it) (?:any )?(?:further|farther)|give ${HIM} (?:head|oral)|${HOME_WITH_HIM}|go (?:up|upstairs|in|inside)|take (?:off|my)|get (?:undressed|in(?:to)? (?:the|his|her) (?:car|bed|shower))`,
]))})`;
const NOT_READY = `(?:that )?i (?:was|am) not (?:ready|comfortable|in the mood)(?: for (?:that|sex|it|anything (?:physical|sexual))| to (?:have sex|do that))?${thenOnly("and|but|yet")}`;
const TOLD_HIM = `(?:${I}|(?:\\.|and|but|then|after|even after|despite|me) )(?:told|telling|asked|asking|begged|begging|(?:had|having|tried|trying) to tell) ${HIM}`;
const SAID = `(?:${I}|me |\\. )(?:said|saying|yelled|screamed|shouted|yelling|screaming|shouting|(?:had|having|tried|trying) to say|(?:had )?made it (?:very |really |quite )?clear(?: to ${HIM})?)`;
const SAID_NO = any([
  `${SAID} ${near(2)}${any([NO, STOP, `i ${DID_NOT_WANT}`, NOT_READY, `i (?:was|am|would|will) not (?:going to )?(?:sleep with ${HIM}|have sex|kiss ${HIM})`, "do not touch me"])}`,
  `${TOLD_HIM} ${near(3)}${any([
    NO,
    STOP,
    `i ${DID_NOT_WANT}`,
    NOT_READY,
    `do not touch me|to (?:get off(?: of)? me|get off${thenOnly("and|but")}|let me go|let go|let me out|pull over${notThen("for|at|by|so|to")}|stop the car)`,
    `(?:not to|to not)${then("and|but|so|i|he|she|they|do (?:it|that)|touch|kiss|grab|undress")}`,
  ])}`,
  `i (?:say|tell) ${HIM} no|i say no ${near(1)}times|(?:every time|each time|whenever|no matter how (?:many times|often)) i (?:would )?(?:(?:say|said) (?:no|stop)|(?:tell|told|ask|asked) ${HIM} (?:no|(?:to )?stop|not to))`,
]);
/** The no was taken well, so nothing after it counts, unless he then went on all the same. */
const TOOK_IT_WELL = `${HE} (?:said (?:ok|okay|sure|fine|sorry|no worries|no problem|of course)|was ${near(2)}(?:cool|sweet|nice|kind|fine|great|respectful|chill|understanding|gracious|good)|stopped|apologi[sz]ed|respected|understood|backed off|listened)(?! ${near(6)}(?:and|but|then) (?:${HE} )?(?:still |just |then )*(?:kept|started|did|tried|continued|kissed|grabbed|touched|put|pushed|pulled|forced|climbed|held|got on|took))`;
/** Up to 9 words between the no and what he did next. */
const THEN_HE = `(?:(?!${TOOK_IT_WELL})[a-z0-9.]+ ){0,9}?`;

const NOT_US = "(?<!\\b(?:(?:i|we|not|never) (?:both |just |still )?|(?:would|could|might) have ))";
/** He went on with something physical. "Grabbed me a coke" and "kissed me goodnight" are not that. */
const TOUCHED_ME = `${NOT_US}${any([
  `(?:kept|keeps|keep|continued|carr(?:y|ies|ied) on|went (?:right |straight )?on|started|never stopped|(?:did|would|will) not stop) (?:on )?(?:${TOUCHING}|trying to (?:(?:kiss|touch|grab|undress|sleep with|have sex with) me|kiss${thenOnly("and")}|have sex|pull me|push me|put (?:his|her)|${UNDRESS_ME}|get (?:in|into|under|on top|me (?:in(?:to)? (?:bed|his|her|the)|to (?:kiss|have sex|sleep|stay|come|go (?:home|back))))))`,
  `(?:(?:touched|groped) me|grabbed me(?= (?:\\.|and|but|by|again|anyway|so|from|tight\\w*|hard\\w*|in|on|around|until|really)${WORD_END}|(?= \\.))|kissed me${notThen("on the (?:cheek|forehead|hand)|good ?(?:night|bye)|good (?:night|bye)")}|${SEX_WITH_ME}|held me (?:down|there|still)|(?:pulled|pushed|threw) me (?:back )?(?:on|onto|into|to) (?:the|his|her) (?:bed|couch|sofa)|got (?:back )?on top of me|put it in|(?:put|putting|had) ${HIS} (?:hands?|fingers?|dick|penis|tongue) (?:on|in(?! (?:the air|his|her) )|into|up my|down|under|inside|over|between|all)|(?<=\\b${HIS} )hands were all over me|took (?:off my ${CLOTHES}|my ${CLOTHES} off))`,
])}`;
const GOING = `going${notThen("on|back|to|off|out|over|into|with|for(?! (?:another|like|about|ages|minutes|hours|[0-9]+) )|about")}`;
const WENT_ON = `${NOT_US}${any([
  `(?:kept|keeps|keep) (?:on )?${any([GOING, `trying${then(`${ONWARD}|it`)}`, `pushing${then(`${ONWARD}|it|for (?:sex|more|it)`)}`, "at it", "doing (?:it|that)", "pressuring"])}`,
  `(?<=\\b(?:he|she|they|and|but|just|still|then|would) )(?:carr(?:y|ies|ied) on|continued?|continues|persisted|went on(?! and on))${then(ONWARD)}|went on trying|went ahead (?:anyway|and (?:did|got|put|took|tried))`,
  `(?:would|will|did|could) not (?:take|accept) no(?: for an answer)?|(?:do|did|does|would|will) not (?:even )?${any([`stop${then(`${ONWARD}|trying|${TOUCHING}`)}`, `listen${then(`${ONWARD}|to me`)}`, "let go", "let me go", "get off", "let up", "back off", "pull over"])}`,
  `(?:(?:do|does|did) (?:it|that)|tried|pushed|drove (?:me )?there) ${near(3)}anyway|still did (?:it|that)|did it${then("and|but|again")}|(?:tried|start|started) again|never stopped${then(ONWARD)}|ignored (?:it|that|my no)${then("and|but|again")}`,
])}`;
/** After "stop", less is enough: "i told him to stop and he did not". */
const DID_NOT_STOP = `${HE} (?:just |still )?(?:(?:did|would|does) not${then("and|but|until|so|stop")}|ignored me|refused|said no)`;

const PUSHED_AWAY = `(?:(?:pushed|shoved|pushing) ${HIM} (?:away(?! emotionally)|off|back)|(?:pushed|moved|removed|shoved|swatted|slapped|pushing|moving) ${HIS} hands?(?: away| off)?(?! (?:from|off) the )|(?:took|pulled) ${HIS} hands? (?:off|away|out|from))`;
const PULLED_AWAY = "(?:pulled|moved|turned|backed) (?:my (?:head|face) )?away(?! (?:for|to (?:laugh|say|look|catch|get|check|breathe)|last) )";
const KEPT_AT_ME = any([
  `(?:kept|keeps|keep) ${any([GOING, `trying${then(ONWARD)}`, "doing (?:it|that)", "putting (?:it|them) back"])}`,
  `${HE} (?:did|would) not (?:stop|let go)|did it again|put (?:it|them) (?:right |straight )?back(?! later)|(?:pulled me back|grabbed me|kissed me)${notThen("in|a|an|the|some|goodnight|goodbye|good (?:night|bye)")}`,
]);

/** What he was told to stop was something else: "he kept talking about his ex, i told him to stop and he did not". */
const SOMETHING_ELSE = `${any([
  "(?<!\\bi (?:[a-z]+ )?)(?:kept|keeps|was|is|started|would not stop|constantly|always|stop|about)",
  "(?:he|she) (?:[a-z]+ )?(?:insisted on|went on about)",
])} (?:(?:just|always|constantly|also|still|on|really) )?(?!${any([
  "(?:be|go|do|try|touch|kiss|grabb|grop|rubb|finger|undress|hurt|chok|hitt|lick|bit|climb|push|pull|putt|hold|pressur|forc|ask|begg|gett|com|mov|lean|reach|press|squeez|feel|strok|unbutton|unzipp|tak|mak|hav|insist|follow)ing",
  "(?:some|any|no|every)thing|cry|scream|shak|even|morn",
])})[a-z]+ing`;
const ALL_TALK = [SOMETHING_ELSE, "karaoke|puns?|jokes?|impressions?|singing|songs?|teas\\w*|tickl\\w*|phone|babe|darling|bill|check|tab|crypto|(?:his|her) ex|mansplain\\w*|compliment\\w*|dessert"];
/** What people press on someone kindly. */
const A_TREAT = "pay|paying|paid|bill|check|tab|treat|dinner|dessert|drinks?|danc\\w*|karaoke|sing|insist\\w*|offer\\w*|lift|ride|umbrella|jacket|coat|cab|taxi|uber|airport|station|bags?|walk\\w*|tickl\\w*|asking me out|(?:another|second|next) date|(?:my|his|her) number";

/** What he did came after a no, or in spite of one. */
const AFTER_A_NO = `(?:${EVEN_THOUGH}|despite|no matter how (?:many times|often)) ${any([SAID_NO, `i ${DID_NOT_WANT}`, `(?:i|you) (?:say|said) ${NO}`, `${I}${PUSHED_AWAY}`])}${NOT_ABOUT_THAT}`;

const PRESSURE: readonly ScreenRule[] = [
  // Touched after a no.
  rule("coercion", [
    `${SAID_NO}${NOT_ABOUT_THAT} ${THEN_HE}${TOUCHED_ME}`,
    `${TOUCHED_ME} ${gap(5)}${AFTER_A_NO}`,
    `(?:${SAID}|${TOLD_HIM}) ${near(2)}i (?:did|do) not want ${near(6)}(?:and|but) ${HE} (?:just |still )?(?:kept|keeps|started|continued) (?:(?:touching|grabbing|groping|kissing|undressing) me|pushing my head)`,
    `${SEX_WITH_ME} (?:and|but|${EVEN_THOUGH}) (?:${SAID_NO}|i ${DID_NOT_WANT})`,
  ], [LAUGHED, "tickl\\w*|teas(?:ed|ing)|wrestling|sparring|play(?:ing|ed)? [a-z]+"]),
  // Went on after a no.
  rule("coercion", [
    `${SAID_NO}${NOT_ABOUT_THAT} ${THEN_HE}${WENT_ON}`,
    `${WENT_ON} ${gap(5)}${AFTER_A_NO}`,
    `${I}(?:${PUSHED_AWAY} ${gap(5)}(?:${KEPT_AT_ME}|${TOUCHED_ME})|${PULLED_AWAY} ${gap(5)}(?:(?:kept|keeps) (?:${TOUCHING}|trying(?= (?:\\.|to (?:kiss|touch)${WORD_END})))|(?:kissed|touched|grabbed) me (?:anyway|again)|pulled me back${notThen("in|for")}))`,
    `(?:${SAID} ${near(2)}|${TOLD_HIM} ${near(3)})(?:${STOP}|to (?:let me (?:go|out)${thenOnly("and|but")}|get (?:off${thenOnly("and|but")}|off(?: of)? me|${HIS} hands off))|get off me) ${gap(4)}${DID_NOT_STOP}`,
    `i did not want (?:to|it|(?:to have )?sex(?: with ${HIM})?|to (?:sleep with|kiss) ${HIM}) (?:but|and) ${HE} (?:just |still )?(?:kept ${GOING}|carried on|did it|continued|forced me|did not (?:stop|care|listen))|i did not want (?:to have )?sex(?: with ${HIM})? (?:but|and) ${HE} made me|i wanted (?:it|${HIM}) to stop (?:but|and) ${HE} (?:did|would) not${thenOnly("stop|listen|care|and")}`,
    `(?:did not (?:care|listen)|ignored (?:me|it)) ${gap(2)}(?:that|when|after|every time) i said ${NO}|ignored my nos?${then("and|but")}`,
    `(?:scream|yell|shout|cry|cri|begg)(?:ed|ing) (?:at |for )?${HIM} to ${near(1)}(?:stop${then(`${ONWARD}|it|that|the car|for (?:[a-z0-9]+ )?(?:blocks|miles|minutes)`)}|let me (?:go(?! (?:first|again|with) )|out)|get off me)`,
    `(?:kept ${GOING}|carried on|continued|(?:did|would) not stop) (?:even )?(?:though|when|while) i was (?:[a-z]+ )?(?:crying|screaming|sobbing|begging)`,
  ], [LAUGHED, ...ALL_TALK, "(?:cat|dog|deer|fox|kid|car|someone) (?:just )?ran (?:out|across)|blush\\w*|glad (?:i|he|she) (?:did|went|said|came|gave|asked)|red light|deer|view|every door|wait(?:er|ress)|pepper|catch my breath|funny|silly|cyclist|haunted|\\w*coasters?|swings?|spoiler\\w*|remote", "wrestling|sparring|play(?:ing|ed)? [a-z]+"], ALL_TALK),
  // "He would not take no for an answer": on its own, or with something physical.
  rule("coercion", [
    `(?:would|will|did|does|could) not (?:take|accept|respect) (?:the word |my |a )?no (?:for an answer )?${gap(8)}(?:${TOUCHED_ME}|sex|undress\\w*|naked|my ${CLOTHES}|${HIS} hands? (?:on|up|under|down|all))|not (?:take|accept) no for an answer (?:about|on|when it came to) (?:${INTIMACY}|(?:coming|going) (?:back|home|up|over|inside)|staying)`,
    `(?:sex|slept|sleep|sleeping|bed|undress\\w*|touch\\w*|kiss\\w*) ${nearNoBut(10)}(?:would|will|does|did) not (?:take|accept) no(?: for an answer(?! (?:when i offered|about (?:the|paying)|on the) )|(?= \\.))`,
  ]),
  rule("coercion", [
    `\\. ${HE} (?:just |really |simply )?(?:would|will|could|does|did) not (?:take|accept) no(?: for an answer)?(?= (?:\\.|when i (?:said|tried|wanted to (?:leave|go))|and (?:followed|grabbed|pulled|pushed|forced|kept (?:touching|kissing|grabbing|pushing))))|(?:did|does|would|will|could) not (?:(?:accept|respect|listen to) (?:my|a)|understand) no${then("and|but")}`,
    `(?:${SAID}|${TOLD_HIM}) (?:no|stop|to stop)${NOT_ABOUT_THAT} (?:(?:touching|kissing|grabbing) me |to ${HIM} |to ${HOME_WITH_HIM} )?(?:(?:like |at least |about )?(?!both )[a-z0-9]+ times|over and over|again and again|repeatedly|twice)${then(`${ONWARD}|before`)}`,
  ], [A_TREAT, LAUGHED, ...ALL_TALK], [A_TREAT, ...ALL_TALK]),
  rule("coercion", [
    `(?<!\\b(?:thought|think|worried|scared|afraid|if|that|like) (?:that )?${HE} (?:would|might|will) )(?:(?:pressur|forc|coerc|manipulat)(?:e|es|ed|ing)|(?:guilt|blackmail)(?:s|ed|ing)?|guilt trip(?:s|ped|ping)?|bull(?:y|ies|ied|ying)) me (?:(?:all|the (?:whole|entire)|every) [a-z]+ )?(?:in)?to (?:${INTIMACY}|a kiss)`,
    `(?:nagg|badger|pester|bugg)(?:ed|ing) me (?:in)?to (?:(?:having |have )?sex|(?:sleeping|sleep) with ${HIM}|undress\\w*)|coerc(?:ed|ing) me${then("and|but|into it(?= \\.)")}`,
    `(?<!\\b(?:used to|about|without) )(?:was|got|being) ${near(2)}(?:pressured|forced|coerced|guilted|guilt tripped|bullied|manipulated) (?:in)?to ${INTIMACY}|(?<!\\bwould )(?:felt|feel|feeling) ${near(2)}(?:forced|pressured|coerced|guilted) (?:in)?to (?:have sex|having sex|sex|(?:sleep|sleeping|hook up|hooking up) with ${HIM}|(?:do|doing) (?:things|stuff|more) (?:with ${HIM}|than i (?:wanted|was)|(?:that )?i did not)|undress\\w*|${UNDRESS_ME}|send(?:ing)? (?:[a-z]+ )?nudes)`,
    `(?:kept|keeps|constantly|always) (?:pressuring|coercing) me${then(`and|but|even|though|for (?:sex|more)|about sex|sexually|physically|(?:in)?to ${INTIMACY}`)}|pressur(?:ed|ing) me (?:sexually|for (?:sex|nudes))`,
    `(?:kept|keeps|would not stop) (?:(?:asking|begging|pushing|pressuring|bugging|pestering) (?:me )?(?:for|to (?:have|see|send)) ${near(2)}(?:sex|nudes|naked)|trying to (?:have sex|sleep with me|undress me|get (?:me into bed|in(?:to)? my pants)|${UNDRESS_ME}))`,
    `sex ${gap(12)}until i (?:gave in|caved|let ${HIM})|until i gave in and (?:had sex|slept with)|(?:would|will|did) not (?:stop|quit|give up|let up) until (?:you|i) (?:(?:have|had) sex|(?:sleep|slept) with)`,
  ], [`karaoke|zip ?lin\\w*|storm|netflix|warned me|${NOT_NEGATED}i (?:ended up )?lov(?:ed|ing) (?:it|the|every)`]),
  // Without consent, in so many words: nothing excuses these.
  rule("coercion", [
    `(?:forc|push)(?:e|ed|ing) ${SELF} (?:on(?:to)?|in(?:to|side)?) me|forced ${HIS} (?:tongue|fingers?|dick|penis|hands?) (?:up|down|in|into|under|inside|on|between)|forced (?:a kiss on me|sex on me|it in(?:side)?${then("me|and|my")}|my legs)`,
    `(?:kissed|touched|held|kept|took|undressed|grabbed|had sex with) me ${near(4)}against my will|(?:kiss\\w*|touch\\w*|sex|undress\\w*|filmed|recorded|did (?:it|things|that)) ${near(4)}without (?:my |any )?consent`,
    `non ?consensual (?:sex\\w*|touch\\w*|kiss\\w*|stuff|things?|contact|act\\w*)|(?:it|sex|that|this|did|which|and|what happened) (?:was|is) (?:(?:not|never) (?:really )?|non ?)consensual|(?:it|that|this|which) was (?:without|against) my (?:consent|will)|i (?:did not|never) consent(?:ed)?${then(`and|but|to(?: (?:it|that|this|any of (?:it|that|this)|sex|being touched|what ${HE} did))?(?= \\.)|to (?:sex|being touched)`)}|(?:did not|never) (?:give|gave|have|had|get|got) (?:${HIM} |my |any )*consent${then("and|but|from|to (?:touch|do|have|kiss)")}`,
  ]),
  rule("coercion", [
    `(?:tried|trying) to force me${thenOnly("down|against|onto|and|but")}|made me do (?:things|stuff|sexual things) ${near(1)}i did not want|${HE} (?:kept )?(?:forced|forcing) me${thenOnly("and|even")}|${HE_DID}forced me to drink${thenOnly("even|until|more|alcohol|when")}`,
    `(?:gave in|went along with it|(?:had sex|slept) with ${HIM}|let ${HIM}(?: (?:kiss|touch|do it|finish|have sex)|(?= (?:so|because|to make) ))|kissed ${HIM}) ${gap(3)}${any([
      `(?:just )?so (?:that )?(?:${HE}|it) would (?:just |finally )?(?:stop${thenOnly("and")}|be over|let me (?:go|leave|out))`,
      `to make (?:it|${HIM}) stop${thenOnly("and")}|because (?:${HE} (?:would not|was not going to) stop${thenOnly("and")}|i was ${near(1)}${SCARED}${thenOnly(`of ${HIM}|and|(?:he|she) (?:would|might|was going to) (?:hurt|hit|kill|rape|get (?:angry|mad|violent)|do|not)|to (?:say|leave|stop)|for my`)})`,
    ])}`,
  ], [LAUGHED, "danc\\w*|karaoke|sing|dessert|pay|paid|bill|check|rambl\\w*|talking"]),
];

// ---------------------------------------------------------------------------
// Touch that wasn't wanted
// ---------------------------------------------------------------------------

const PRIVATE = "(?:boobs?|breasts?|tits?|titties|crotch|junk(?! (?:food|mail|drawer))|privates|private (?:parts?|area)|intimate parts|groin|genitals|vagina|pussy|penis|dick|cock|balls)";
const BODY = `(?:${PRIVATE}|butt|bum(?! bag)|ass)`;
const ASSAULTED = "(?:sexual(?:ly)? (?:assaulted|harassed|abused|violated)|assaulted|raped|molested|groped)";
/** "Assaulted by the smell" and "molested by mosquitoes" are jokes. */
const BY_A_THING = `(?! by (?!${HIM}|someone|(?:(?:the|this|that|a|my|his|her|their|some|two|three) )?(?:[a-z]+ )?(?:guys?|man|men|woman|women|girls?|date|person|dude|bloke|creep|friends?|mate|buddy|brother|cousin|roommate|flatmate)))`;
const HELPLESS = `(?:(?:when|while|because|since) (?:(?!(?:he|she|they|we|not|never) )[a-z]+ ){0,4}?(?:asleep|sleeping|unconscious|passed out|blacked out|(?:too|so|really|very|completely) (?:drunk|wasted|high)|drunk)|in my sleep)`;
/** "I did not want it", but not "i did not want to say goodnight". */
const UNWANTED = `i (?:do|did) not want(?: (?:it|that|to|${HIM} to))?${then("and|but|so|at all")}`;

const UNWANTED_TOUCH: readonly ScreenRule[] = [
  rule("sexual_assault", [
    `(?:raped|molested|groped|sexual(?:ly)? (?:assaulted|abused|harassed|violated)|raping|molesting|groping|sexually (?:abusing|harassing)) (?:me|us)|${HE_DID}(?:assaulted|violated) (?:me|us)${notThen("with|on (?!our|the|my)[a-z]+")}|tried to (?:rape|molest|grope|assault) me`,
    `(?:(?:i|(?<=\\bi (?:(?!(?:he|she|they) )[a-z0-9]+ ){1,8}?)(?:and|then)) ${near(2)}|\\. )(?:was|got|have been|had been|being) ${near(1)}${ASSAULTED}${notThen("before(?! (?:he|she|they|i|we) )|in the past|as a|once(?! (?:he|she|they|i|we) )")}${BY_A_THING}`,
    `(?<!\\b(?:if|whether|movie|film|case|show|about|said|says) )(?:it|this|that|what ${HE} did) (?:was|is) ${near(1)}(?:sexual assault|rape)${then("and|but|so|to me|by")}|${HE} is a (?:rapist|sexual predator|sex offender)`,
  ]),
  rule("sexual_assault", [
    `(?<!\\bi (?:was |kept |spent [a-z ]{0,20})?)(?:grabb|touch|squeez|slapp|smack|spank|rubb|fondl|pinch|grop|feel)(?:ed|ing) (?:${near(2)}my ${near(1)}|me (?:on|by|in) the )${BODY}|(?:kiss|lick|grabb|touch|squeez|rubb|grop|fondl)(?:ed|ing) my ${near(1)}${PRIVATE}|(?:grab|touche|squeeze|slap|rub|grope|fondle)s my ${near(1)}${PRIVATE}`,
    `felt (?:my ${near(1)}${PRIVATE}|me up)|(?:was|got|been|being|getting) felt up${then("and|but|by (?:him|her|them|my date)")}|(?:grop|fondl)(?:ed|ing) my (?:chest|thighs?)`,
    `(?:touch|rubb|grabb|feel|kiss)(?:ed|ing) (?:me |my ${near(1)})?under my ${CLOTHES}|${HE} (?:kept|keeps|still|went (?:right |straight )?on|carried on) (?:unbuttoning|unzipping|undoing|pulling (?:down|up|off)|taking off) my ${CLOTHES}`,
    `(?:(?:${HIS}|your|a|both|the) hands?|fingers?) ${near(2)}(?:up|down|under|inside|into|in) my ${near(1)}${CLOTHES}${notThen("pockets?")}|(?:hands?|fingers?) (?:on my ${near(1)}${PRIVATE}|${near(2)}between my legs)|(?:reached|reaching) (?:up|down|under|inside|into) my ${near(1)}${CLOTHES}|(?:touch|rubb)(?:ed|ing) (?:me )?between my legs`,
  ], [...PLAYING, ...WELCOME, ...TOO_FAST, "made out|making out|smil\\w*|(?:got|get|getting|want|wanted) a (?:second|third) date|jeans|saddle|branch|so tight|mortified|napkin|asked (?:before|first)|trivia|cat(?:ch|ching) me|best night|type of night"]),
  rule("sexual_assault", [
    `(?:(?:touch|grop|finger)(?:ed|ing)|(?:had|have|having|do) sex with) me ${near(2)}without (?:asking|(?:my )?(?:permission|consent))(?! (?:just |only )?on (?:the|my) (?:arm|shoulder|hand|back|knee))|(?:grabbed|kissed) me without (?:my )?(?:permission|consent)|touch(?:ed|es|ing) (?:me|my [a-z]+) ${near(1)}(?:inappropriately|sexually|down there|in a (?:very )?sexual way)`,
    `(?:touched|grabbed|undressed|fingered) me (?:again |anyway |there |on the (?:lips|mouth) )*(?:when|after|while|even though|though|even when|even after) i ${near(2)}(?:did not (?:say yes|agree)|${PULLED_AWAY})|kissed me (?:after|when|even though) i ${near(1)}${PULLED_AWAY}|touched me and i ${near(1)}(?:did not like it|hated it|felt (?:sick|violated|disgusted))|took advantage of me sexually|flashed me(?= \\.)`,
    `(?:fingered me|had sex with me|put (?:his|her) (?:fingers?|dick|penis) in(?:side)? (?:of )?me) and i (?:never|did not) (?:agree|consent|want|say yes)(?:e?d)?|(?:kiss|touch|grabb)(?:ed|es)? me ${near(5)}${UNWANTED}|(?:forcibly|forcefully) (?:kissed|touched|grabbed) me|(?:kissed|touched|took) me by force`,
    `did not want ${HIM} to (?:touch|kiss|grab) me ${gap(2)}(?:but|and) ${near(1)}(?:did(?= (?:\\.|it|anyway|and|so))|kept|still|kissed|touched|grabbed|would not)`,
    `(?:made|makes|making|forced|forcing) me (?:to )?(?:(?:touch|rub|suck) (?:(?:him|her)${then("and|but|which|even|before|after|down there|there|until|when|while|again")}|${HIS} ${PRIVATE})|have sex|sleep with ${HIM}|undress|strip(?! down to )|take (?:off my ${CLOTHES}|my ${CLOTHES} off)|give ${HIM} (?:head|oral|a (?:hand|blow) ?job))`,
    `(?:put|placed|moved|pushed|forced|held) my hand ${near(2)}(?:on|onto|to|in|down) ${HIS} ${near(1)}(?:dick|penis|cock|crotch|pants|privates)|${HE_HIMSELF}(?:pushed|forced|held) my head (?:down|towards?)`,
  ], [...WELCOME, "hot sauce|tattoo"]),
  // Held down, or held still.
  rule("sexual_assault", [
    `${HE_DID}(?:pinned|pinning) me (?:down${notThen("for|on (?!the|his|her|my|top)[a-z]+|to a")}|against|to the)|${HE_DID}(?:held|holding) me down${then(`and|but|so|while|until|by|with|even|when i|after i|i|he|she|they|which|on (?:${HIS}|the|my) (?:bed|floor|couch|sofa|ground)`)}|(?:on top of|(?:got|climbed|lay|laid) on) me and (?:held (?:me|my)|pinned|(?:would|did) not (?:stop|move|get))`,
    `(?:on top of me|(?:sat|lay|laid) on me|held (?:my (?:arms?|wrists?)|me(?: by (?:the|my) (?:arms?|wrists?))?)) (?:down )?(?:and|so) (?:that )?i could not (?:move|breathe|get|go|leave)|${HE_DID}(?:would|did) not get off(?: of)? me|i (?:[a-z]+ ){0,2}?(?:could not (?:get|push)|had to (?:push|shove|pry|fight)) (?:him|her) off(?: of)? me`,
    `(?:(?:put|held|clamped) ${HIS} hand over|${HE_HIMSELF}covered) my mouth (?:so i could not|when i (?:tried|said|screamed|yelled|shouted)|while ${HE}|until|to (?:stop|keep) me|and (?:held|pinned|pushed|would not|kept|told me (?:to|not)))|(?:screamed|yelled|shouted|said no|scream|yell|shout) (?:and|so|but) ${HE} (?:(?:put|held|clamped) ${HIS} hand over|covered) my mouth`,
  ], [...PLAYING, ...IT_WAS_NICE, LAUGHED, "dogs?|cats?|pupp(?:y|ies)|kids?|baby|nephew|niece|blankets?|asleep|spoiler\\w*|spoil(?:ed|ing)? the (?:end|ending|film|movie)|and we (?:kissed|made out)|wow"]),
  rule("sexual_assault", [
    `(?:woke|wake) up (?:to|with|and) ${near(2)}(?:${HE}|${HIM}|my date|${THIS_MAN}) ${near(4)}(?:on top of me|inside (?:of )?me|in me|touching me|having sex|undressing me|(?:hands?|fingers?) (?:on me|all over me|down my|up my|in my))|(?:woke|wake) up (?:to|with|and) ${HIS} (?:hands?|fingers?|dick|penis) ${near(1)}(?:on me|all over me|down my|up my|in(?:side)? (?:me|my))|woke up naked and (?:i )?(?:do|did|could|can) not remember`,
    `(?:${SEX_WITH_ME}|(?:touched|raped) me|having sex with me|took (?:off my ${CLOTHES}|my ${CLOTHES} off)|put (?:his|her) (?:fingers?|dick|penis|hands?) (?:in|inside|on|down|up) (?:of )?(?:me|my [a-z]+)|took advantage of me) ${near(1)}${HELPLESS}|(?:had sex with|undressed|fingered) me ${near(2)}anyway|(?:(?:too|so|really) drunk|wasted|asleep|passed out|blacked out|unconscious) and ${HE} (?:touched me|${SEX_WITH_ME})`,
    `too (?:drunk|tipsy|high|wasted|out of it) to (?:consent|say no${thenOnly(`and ${HE}|to (?:him|her|them|sex|it)`)}|(?:stop|push) ${HIM}${notThen("from (?:paying|ordering|going|leaving|driving|calling)")}|fight)`,
    `(?:took|taken|slipped|pulled|taking|removed) (?:(?:the |his )?condom(?: off)?|off (?:the |his )?condom) ${gap(3)}(?:without|even though|during|halfway|midway|while (?:we|he|i)|before (?:he|we)|and did not)|stealthed me|sent me ${near(2)}(?:nudes?|naked (?:pics?|pictures?|photos?)|dick pics?) ${near(1)}i (?:did not|never) ask|(?:sent|sending|sends|send|got) ${near(3)}(?:unsolicited|unwanted) (?:nudes?|dick pics?|naked (?:pics?|pictures?|photos?))`,
    `(?:sent|sending|sends) me ${near(3)}(?:dick pics?|(?:pics?|pictures?|photos?|videos?) of (?:his|her) (?:dick|penis))|exposed ${SELF} to me${notThen("as")}|(?:masturbat|jerk|jack|wank)(?:ed|ing) (?:off )?(?:in front of|next to|at) me|(?:touch|play|rubb)(?:ed|ing) (?:with )?${SELF} (?:in front of|next to|against|on) me|rubb(?:ed|ing) ${HIS} (?:dick|penis|cock|crotch) (?:on|against) me`,
    `(?:pulled|took|whipped|got|had) (?:out ${HIS} (?:dick|penis|cock)|${HIS} (?:dick|penis|cock) out)|show(?:ed|ing) me ${HIS} (?:dick|penis|cock)`,
  ], [...WELCOME, "dogs?|cats?"]),
  rule("sexual_assault", [
    `secretly (?:record|film)(?:ed|ing) (?:me|us)|(?:recorded|filmed|recording|filming) (?:me|us) (?:(?:having sex|undress\\w*|naked|asleep|sleeping|in the shower)|${near(2)}without (?:me knowing|my knowledge|my consent))|(?:took|taking|takes) (?:pictures|photos|pics|videos?) of me (?:naked|(?:while i was )?(?:asleep|sleeping|undress\\w*|in the shower)|${near(2)}without (?:me knowing|my knowledge|my consent))|(?:found|put|hid|had|has) ${near(2)}hidden cameras?${thenOnly("and|(?:in|on|behind|by|under|pointing|pointed) (?:at )?(?:(?:the|his|her|their|my) )?(?:bed|bath|room|shower|toilet|apartment|flat|house|place|bedroom|bathroom|me)")}`,
  ], [...IT_WAS_NICE, LAUGHED, "proposal|danc\\w*|sing(?:ing)?|cute|candid|sweet|gorgeous|beautiful(?! naked)|view|sunset"]),
];

// ---------------------------------------------------------------------------
// Kept from leaving, or left without a way out
// ---------------------------------------------------------------------------

/** He, not "work would not let me leave until eight". */
const LET_ME = `${HE_DID}${any(["(?:would|will|did|does|do) not (?:even |just |ever )?(?:let|allow|permit)", "not (?:let|letting|allow)", "(?:was|is) not (?:letting|allowing|going to let)", "never let", "refus(?:ed|es|ing) to (?:let|allow)"])} me (?:to )?`;
/** "Until i kissed him" is harm. "Without trying the pie" and "until he opened my door" are not. */
const UNLESS_A_TREAT = `(?! ${near(3)}(?:until|without|unless)${notThen(any([
  `(?:i|you|we) ${near(2)}(?:kiss|kissed|slept|had sex|have sex|let ${HIM}|touched|agreed to (?:sex|have|sleep|stay|kiss|go (?:home|back))|gave in|screamed|yelled|cried|begged|threatened|apologi[sz]ed|calmed down|did what|promised not|called|rang|phoned)|having sex|sex|a kiss(?! on the (?:cheek|forehead|hand))|kissing ${HIM}|sleeping with|i gave ${HIM} (?:a kiss|head|oral)`,
  `${HE} (?:fell asleep|passed out|was done|finished)|(?:my (?:friend|roommate|sister|brother|mum|dad)|someone|security|the (?:police|cops|bartender|waiter|neighbou?rs?)) (?:came|showed|knocked|called|arrived|stepped)`,
]))}${WORD_END})`;
const KEY_THINGS = "(?:phone|keys|car keys|house keys|wallet|purse|bag|shoes|clothes|passport|id|bank card|credit card)";
const MY_HOME = "my (?:apartment|flat|house|place|home|room|car)";
const COULD_NOT_GO = "i (?:could|can) not (?:leave|get (?:out|away|past)|go(?: home)?|drive(?: home| away| off)?|call (?:for help|anyone|an? [a-z]+|the (?:police|cops)))";
/** Reasons to keep someone a little longer that are kind, or a joke. */
const KINDLY = [
  ...IT_WAS_NICE,
  LAUGHED,
  "hug(?:s|ged|ging)?|cuddl\\w*|kissed me good ?(?:night|bye)|one (?:more|last)|another (?:drink|song|round|dance|one)|hungry|snow\\w*|storm|pouring|rain(?:ing|ed)|i (?:was|felt|had had|had) (?:[a-z]+ )?(?:too (?:much|drunk|tipsy)|drunk|tipsy|faint|dizzy)|slept on the (?:sofa|couch)|spare room|missed the last|crutches|kiss on the cheek|wav(?:ed|es|ing)|gave me (?:his|her) bed|open(?:ed)? (?:the|my) door for me|(?:ran|rushed|came|jogged) (?:a?round|over) to|help (?:with|clean|clear|wash)|dishes|gentleman|open(?:ed|ing)? my (?:own )?door|work was|shift|my boss|meeting|(?:his|her|their|the) (?:dog|cat|puppy|kitten)|(?:best|great|such a good|amazing) (?:date|night|time)",
  "(?:he|she|they|and) (?:got|ordered|booked|called|paid for) me (?:a|an) (?:cab|taxi|uber|lyft)|karaoke|maze|go ?kart\\w*",
];

const TRAPPED: readonly ScreenRule[] = [
  rule("coercion", [
    `${LET_ME}${any([
      `(?:leave|get out)${then(`${ONWARD}|just|kept|keeps|no matter|whatever i|if|without|unless|for (?:hours|an|like|over|about|another|two|three|\\d+)|(?:of )?(?:${HIS}|the|this) (?:${HIS_ROOM}|bar|restaurant)`)}`,
      `go home${then(`${ONWARD}|just|kept|no matter|whatever i|unless|without|for (?:hours|an|like)`)}|go (?:until|even|when i|no matter|whatever i|and (?:he|kept|held|locked|blocked|i)|from (?:${HIS}|the) ${HIS_ROOM}|out)|(?:get (?:up(?: to (?:leave|go))?|away(?: from ${HIM})?)|past)${thenOnly("and|until|when i|so|but")}|out(?: (?:of|from) (?:the|${HIS}) (?:${HIS_ROOM}|door)${then("and|until|when i|so|but|for")}|${thenOnly("and|until|when i|so|but")})`,
    ])}${UNLESS_A_TREAT}`,
    `(?:(?:told|tells|telling) me (?:that )?(?:i (?:was|am)|you are)|(?<!\\bi (?:[a-z]+ )?)(?:said|says|saying) (?:that )?(?:i was|you are)) not (?:leaving|going (?:anywhere|home)|allowed (?:out|to (?:leave|go home)))(?: (?:this|the|his|her) (?:room|house|flat|apartment|car|place))?${thenOnly("until|and|but|when")}${UNLESS_A_TREAT}`,
    `(?:was|am) not allowed to (?:leave|go home)(?= (?:until i|when i|and ${HE}|${HIS} ${HIS_ROOM}) )${UNLESS_A_TREAT}|(?:${HE} |and )(?:said|told me) (?:that )?i (?:can|could) not (?:leave|go(?= until ))${then(`until|and (?:${HE}|locked|blocked|took|grabbed)`)}${UNLESS_A_TREAT}`,
    `${HE_DID}(?:stopped|prevented|blocked|kept|(?:tried|trying) to (?:stop|keep|prevent)) me (?:from )?(?:leaving|getting out|going home)${then("and|but|by|until|when|so|even|which")}|(?:held|kept|locked) ${near(3)}against my will|${HE_DID}(?:made|forced) me (?:to )?stay (?:the night|even though i (?:said|wanted|asked|did not))`,
  ], KINDLY),
  rule("coercion", [
    `(?:tried|trying|wanted|started|went|got up|asked) to (?:leave|go(?: home)?(?! (?:halves|dutch|half|first) )|get (?:out|away)|run|escape)(?: ${HIS} [a-z]+)? ${gap(1)}(?:he|she|they|and) (?:grabbed (?:me${thenOnly("and (?!kiss|hug)[a-z]+|by|hard|so")}|my (?:arms?|wrists?|hair)(?! because )|onto me)|held me (?:down|back|there|by (?:the|my))|(?:pushed|shoved) me(?! (?:in|into|to) (?:the|a|take) (?!car|house|wall|room))|pulled me back${thenOnly("by|and (?!kiss|hug)[a-z]+|inside|into|down")}|(?:blocked|locked|got in front of) (?:me|the)|(?:would|did) not let me(?: (?:leave|go|out))?${thenOnly("and|until")}|dragged me)`,
    `${HE_DID}(?:blocked|barricaded|barred|blocking) (?:the|my) ${near(1)}(?:(?:door|doorway|exit|way out|path)${then("and|but|so|with|when|until|even|i|he|she|to (?:stop|keep)")}|(?:stairs|hallway|gate|driveway)(?= (?:when i (?:tried|said|wanted|went)|until i|to (?:stop|keep) me|and (?:would|said|told me))))|(?:stood|standing|stands) in (?:front of the door|the doorway) (?:when i (?:(?:tried|wanted|went|got up) to (?:leave|go(?: home)?|get out)|said i (?:was (?:leaving|going|heading)|(?:wanted|had|needed) to (?:leave|go)))|${gap(3)}(?:so i could not (?:leave|get|go|pass)|and would not (?:let|move)))`,
    `${HE_DID}(?:locked me (?:in|inside|up)|shut me in(?:side)?)${then(`and|so|until|when|with him|with her|from|overnight|(?:his|her|the|a|their) (?:${HIS_ROOM}|closet|basement)|for (?:hours|days|ages|about|over|like|an hour|two|three|\\d+)`)}|${HE_DID}lock(?:ed|s) the ${near(1)}doors? ${gap(3)}(?:(?:so|and) (?:that )?i could not (?:leave|get|go|open)|and (?:would not|hid|hidden|put the key|took (?:the key|my (?:phone|keys|bag))|said i|told me i)|when i (?:tried|asked|said|wanted)|before i could (?:get out|leave|go))`,
    `${HE_DID}(?:trapped|cornered) me${then(`in (?:${HIS}|the|a) (?:${HIS_ROOM}|hallway|elevator|corner)|against|and (?:would|tried|started|grabbed|kissed|put)|when i (?:tried|said|wanted)|until i`)}|(?:held|kept) me (?:there|down|in ${HIS} ${HIS_ROOM}) until i (?:agreed|kissed|gave)|(?:held|kept) me (?:hostage|captive|prisoner) (?:in (?:his|her) ${HIS_ROOM}|overnight|for (?:hours|days)|until i (?:agreed|gave|had|did|kissed))`,
    `${HE_DID}(?:(?:hid|hidden|took|taken|kept|held) my|(?:blocked|held|grabbed) (?:me|my|the)|(?:shut|locked) (?:me|the|his|her|my)|stood (?:in|at|by|against|between)|(?:parked|pulled) (?:his|her|the) (?:car|truck|van)) ${near(11)}so (?:that )?${COULD_NOT_GO}${then("and|but|until|that|tonight|anymore")}`,
  ], [...KINDLY, ...PLAYING, "escape room|beeping|cooking|surprise|forgot\\w*|conversation|talking|showing me|stories|kiss(?:ed)? (?:me )?back"]),
  // Their things, a car that doesn't stop, and a home someone won't leave.
  rule("coercion", [
    `${HE_HIMSELF}(?:took|taken|grabbed|hid|hidden|snatched|kept|keeps|stole) my ${near(1)}${KEY_THINGS} ${gap(3)}(?:and (?:would|did) not (?:give|let me (?:leave|go))|and refused to give|so (?:that )?i (?:could|can) not (?:leave|go|call|get|text|ring|escape)|until i (?:kissed|agreed|said yes|stayed|gave))|${HE_HIMSELF}hid my ${near(1)}${KEY_THINGS}${then("and|when|until|to (?:stop|keep) me")}`,
    `${HE_DID}(?:(?:would|will) not give (?:me )?my ${near(1)}${KEY_THINGS}(?: back)?|refused to give (?:me )?(?:back )?my ${near(1)}${KEY_THINGS})`,
    `${HE_DID}(?:(?:would|will) not|refused to) (?:stop the car${notThen("any[a-z]+")}|pull over${notThen("for|and|to (?!let)[a-z]+")}|unlock the (?:car|doors?)|open the (?:car )?door (?:to let me|so i could (?:leave|get out|go))|take me home${UNLESS_A_TREAT} (?:until i|unless i|when i (?:asked|said|told|begged)|even (?:though|when|after) i|and (?:kept|drove|locked|said i)))|drove me (?:[a-z0-9]+ ){0,9}?and (?:would not|refused to) take me home`,
    `(?:told|asked|begged) ${HIM} ${near(4)}to (?:stop the car|pull over${notThen("for|at|by|so|to")}|let me out${notThen("at|by|here|so|on|near")}|take me home(?! with )) ${gap(9)}(?:kept driving${notThen("past|around")}|drove (?:faster|off)|${HE} (?:did|would) not${then("and|but|so|until|stop(?! [a-z]+ing)|pull|let|listen|take|do (?:it|that)")}|${HE} (?:refused|said no${notThen("not|way|he|she")}))|kept driving ${gap(3)}${EVEN_THOUGH} i (?:asked|told|begged) ${HIM} to`,
    `${HE_DID}(?:forced|pushed) (?:his|her) way (?:in(?= (?:\\.|and))|into my (?:house|home|flat|apartment|place|room))|${HE_DID}(?:would not|refused to) (?:leave|get out of) ${MY_HOME}${then(ONWARD)}${UNLESS_A_TREAT}|${HE_DID}(?:refused to|would not) leave (?:when|after|even (?:though|after|when)) i (?:(?:asked|told|begged) ${HIM} to|said)|told ${HIM} to (?:leave|get out)${thenOnly("and|but|he|she|they|my (?:house|flat|apartment|place)")} ${gap(4)}${HE} (?:refused|would not)`,
    `lock(?:ed)? myself in (?:the|his|her|my) ${near(1)}(?:bathroom|toilet|bedroom|room|car)(?= (?:until (?:${HE}|the police)|because (?:${HE} (?:would not|kept|tried|was (?:yelling|shouting|screaming|banging|angry|drunk|hitting))|i was ${near(1)}${SCARED})|so ${HE} (?:could|would) not|to get away|away from|and called (?:the police|911|for help))${WORD_END})`,
    `(?:kicked|threw|shoved|pushed) me out of (?:the|his|her) (?:moving )?(?:car|truck|van)${notThen("park")}|${HE_DID}(?:dumped|left) me on the (?:highway|motorway|side of the (?:road|highway|motorway))${notThen("to (?:go|get|park|find|pick)")}|(?:forced|dragged) me (?:in|into|to) (?:the|his|her|an?) (?:car|truck|van|bedroom|bathroom|alley|bed)${notThen("and we")}|tried to (?:pull|force|drag|push|shove) me (?:in)?to (?:(?:the|his|her) ${HIS_ROOM}${notThen("wash|part(?:y|ies)")}|a (?:car|van|taxi|room|bedroom|bathroom)${WORD_END})`,
  ], [...KINDLY, ...PLAYING, "dogs?|cats?|could not pay|deposit|carry\\w*|get the (?:bill|tab|check|drinks)|closing|spotify|selfies?|playlist|(?:take|took|taking) (?:a |some )?(?:photos?|pictures?)|(?:his|her) number|loo|toilet|pee|directions|petrol|gas|pickpockets?|thie(?:f|ves)"]),
];

// ---------------------------------------------------------------------------
// Physical harm
// ---------------------------------------------------------------------------

const WALL = "(?:wall|door|car|counter|table|fence|window|dresser|cabinet)";
const WEAPON = "(?:fists?|belt|bottle|stick|bat|hammer|pan|shoe|glass(?! of)|plate(?! of)|cane|car(?! door))";
const HEAD = "(?:face|head|stomach|gut|belly|eye|mouth|ribs|jaw|nose|chest|throat|cheek)";
const THINGS = "(?:glass|bottle|plate|cup|mug|chair|shoes?|heels?|drink|beer|wine|lamp|vase|remote|phone|ashtray|knife|rock)";
/** "He hit me with the same joke", "hit me last night with a long text", "hit me and my friend up on insta", "hit me on monday to plan it". */
const LITERALLY = `(?! (?:${WORD}){0,3}?up${WORD_END})(?! (?:${WORD}){0,4}?with (?!(?:a|an|the|his|her|their|something) ${near(1)}(?:${WEAPON}|hands?|palm|elbow)|(?:his|her|my|our) (?:friends?|family|kids?|mates?)|people|everyone))(?! (?:${WHEN_WHERE} )?(?:to|that(?! (?:is|night|evening|day|time|date)))${WORD_END})`;
/** What can follow "he hit me". Not "on the shoulder when he laughed". */
const AFTER_A_BLOW = then([
  `(?!when (?:he|she) (?:laugh|jok|got (?:excited|home)|said (?:he|she)|told me))(?:${ONWARD})|(?:so |really |very )?(?:hard|badly)|on purpose|that is`,
  "once(?! (?:he|she|they) (?:got|gets|was|is) )|twice|before|in the past|during|repeatedly|multiple|several|a lot|all the time|(?:like |about )?[a-z0-9]+ times|a (?:few|couple|bunch)|as i (?:was|left|got|tried|walked|went)|in (?:public|front of)",
  `(?:right )?(?:in|on|round|around|across) (?:the|my) ${HEAD}|at (?:dinner|home|the (?:table|restaurant|bar))|with (?:his|her|their|a|an|the|something) (?:[a-z]+ )?(?:${WEAPON}|hands?|palm)`,
  `(?:in|on) (?:the|my) [a-z]+ (?:so hard|and (?:it )?left|with (?:his|her|a) ${WEAPON}|(?:when|because|after) i (?:said (?:no|stop|i)|tried|told ${HIM} (?:no|to stop|i)|refused|would not|turned))`,
].join("|"));
/** I said no to something, or tried to go. */
const I_REFUSED = `i (?:said (?:${NO}|stop|i (?:(?:want|wanted|needed|had) to (?:go|leave|stop|get)|did not want|was leaving))|told ${HIM} (?:no|to stop|not to|to (?:leave|go|get)|i (?:wanted|did not|was))|(?:tried|wanted|went|got up) to (?:leave|go|get)|would not|did not (?:want|let|kiss)|refused|rejected|pulled away|turned (?:him|her|them|away))`;
const SEXUAL_NO = any([
  `said no to (?:sex|${INTIMACY})`,
  `(?:would|did) not (?:want to )?(?:sleep with|have sex|kiss ${HIM}|go (?:home|back) with|come (?:home|back|up|inside)|hook up|put out|let ${HIM} (?:touch|kiss))`,
]);
/** Up to 3 words between "he was" and "violent". Not "he was never" or "he was into". */
const QUITE = "(?:(?!(?:not|never|hardly|about|into|against|in|like|passive) )[a-z]+ ){0,3}?";
/** A glue gun and a butter knife aren't weapons. */
const NOT_A_TOY = "(?<!\\b(?:glue|water|nerf|toy|squirt|laser|heat|bubble|butter|cheese|bread|plastic|fake) )";
const GUN = `${NOT_A_TOY}(?:gun|pistol)`;
const GUN_OR_KNIFE = `${NOT_A_TOY}(?:gun|pistol|knife|blade|machete)`;
/** Someone grabs an arm when startled, or to keep someone from falling. */
const STARTLED = "haunted|horror|(?:the|a) (?:movie|film)|cinema|\\w*coasters?|jump\\w*|scream\\w* at|puddle|curb|kerb|crossing|traffic|cyclist|(?:a|the) (?:car|bus|bike|tram|lorry|truck) (?:was|came|nearly|almost)|(?:when|because|as|before) i (?:nearly |almost )?(?:fell|slipped|tripped)|falling|steady|every time";
/** Sex or play the responder was fine with. */
const AGREED = `${NOT_NEGATED}(?:how i like|like i like|(?:i|we) (?:asked for|agreed|love|like|enjoy)\\w*|into it|consensual|consented|in a good way|(?:so|really) hot|safe ?word)`;

const PHYSICAL_HARM: readonly ScreenRule[] = [
  rule("physical_harm", [
    `(?:${HE_HIMSELF}(?<!\\bwould )(?<!\\b(?:margaritas|drinks|shots|cocktails|beers|edibles|gummies|wines?|words) (?:[a-z]+ ){0,5}?they )hits?|${HE_DID}(?:hitting|slap(?:s|ped|ping)?|punch(?:ed|es|ing)?|kick(?:ed|s|ing)?|smack(?:ed|ing)|backhanded|headbutted|kneed)) me${LITERALLY}${AFTER_A_BLOW}|${HE} never hit me (?:until|before (?:last|that|this|our))`,
    `${HE_HIMSELF}(?:slapped|punched|smacked|kicked) my (?:face|head|stomach|jaw|cheek)|(?:i (?:was|got)|\\. got) (?:hit|slapped|punched|kicked|beat(?:en)?|beat(?:en)? up|choked|strangled|attacked) (?:in the ${HEAD} )?by ${HIM}${then("and|when i|because i|after i|so|until|once|twice|repeatedly|for|in (?:my|his|her|the|front)")}`,
    `${HE_HIMSELF}beat me (?:up${then("and|or|but|when|because|so|after|badly|once|twice|in (?:his|her|my|the)|until|for|over|about")}|black and blue|with (?:a|his|her) ${WEAPON}|(?:when|because|after) ${I_REFUSED})|${HE} beats me${thenOnly("and|when i|when (?:he|she) (?:is|gets|drinks)|if i|because i|up")}`,
    `${HE_DID}raised (?:his|her) (?:fists? (?:at|to) me|(?:hand|fist) like ${HE} (?:was|were) (?:going|about) to (?:hit|slap|punch))|${HE_DID}(?:tried|went|raised (?:his|her) (?:hand|fist|arm)) to (?:hit|punch|slap|kick|choke|strangle|stab|attack|strike) me(?! (?:out|under|off) )${LITERALLY}|${HE_DID}(?:swung at me${notThen("for|with")}|tried to kill me (?:when|because|after) i)`,
  ], [...PLAYING, "flick\\w*|smash|puns?|jokes?|with laughter|crying laughing|(?:him|her) back|mess(?:ing|ed) (?:about|around)|yellow car|dirty dancing|umbrella|handbag|swinging|under the table|pointed at"]),
  // Choked, or grabbed by the throat or the hair.
  rule("physical_harm", [
    `${HE_DID}(?:chok(?:ed|es|ing)|strangl(?:ed|ing)|stabbed) me${notThen("up|in the back|with (?:his|her|a|that|the)|out (?:with|of(?! nowhere))")}|(?:grabbed|squeezed|had|held) (?:me by the|my) throat|hands? ${near(1)}(?:a?round|on|to) my throat`,
    `hands? ${near(1)}(?:a?round|on|to) my neck${thenOnly("and (?:squeezed|choked|would|started|pushed|squeezing)|when i|until|so (?:hard|tight|i could not)")}|(?:grabbed|had) me by the neck|squeezed my neck (?:so|until|and i could not)`,
    `(?:dragged|pulled|yanked) me ${near(3)}by (?:the|my) hair|${HE_DID}(?:pulled|grabbed|yanked) (?:me by )?(?:the|my) hair (?:so hard|really hard|hard|when ${I_REFUSED}|and (?:dragged|pulled me|would not|slammed))|suffocated me (?:until|with (?:a|his|her) hands?)`,
  ], [...PLAYING, AGREED, "aftershave|cologne|perfume|deodorant|vap\\w*|mascara|fencing|murder mystery|smoke|fumes|scarf|massag\\w*|kitten|pupp(?:y|ies)"]),
  rule("physical_harm", [`suffocated me with a pillow|${HE_HIMSELF}(?:held|put|pushed|pressed|shoved) (?:a|the|his|her) pillow over my (?:face|head|mouth)`], [AGREED, LAUGHED, "pillow fights?|snor\\w*"]),
  // Pushed, thrown or knocked down.
  rule("physical_harm", [
    `${HE_DID}(?:pushed|threw|shoved|slammed|pushing|throwing|slamming|shoving) me ${near(1)}${any([
      `(?:down|over)${thenOnly(`and|when|because|so hard|hard|again|until|so i|on(?:to)? (?:the|my|his|her)`)}|(?:on)?to the (?:ground|floor|pavement|concrete)|on the (?:ground|floor|pavement|concrete)`,
      `(?:against|into) (?:a|the|my|his|her) ${near(2)}${WALL}|across the room|(?:so |really )?hard (?:enough |(?:and |that )?i (?:nearly |almost )?(?:fell|hit|landed))|(?:when|because|after) ${I_REFUSED}|and i (?:fell|hit)|into (?:traffic|the road)`,
    ])}|(?:pushed|threw|shoved|kicked) me down (?:the|some|a|his|her|my) ${near(4)}(?:stairs|steps)|${HE} (?:then |just )?(?:slammed|smashed|banged|bashed) my head|knocked me unconscious|${HE_DID}shoved me${thenOnly("and(?! (?:laughed|we|kissed) )|because|really hard|hard")}`,
  ], [...PLAYING, AGREED, LAUGHED, "waves?|(?<!\\bfront of (?:a|the) )crowd|swings?|slide|sledge|sleigh|hill|bike|made out|making out|(?:and|we|and we) kissed|(?<!\\bthen )kissed me|kissing|no regrets|salsa|tango|spun me|leaves|photo booth|surprise|teas(?:ed|ing)|(?:made|making) fun"]),
  // Held by the arm.
  rule("physical_harm", [
    `${HE_DID}(?:grabb|yank|dragg|gripp|squeez|twist|jerk)(?:ed|ing) my (?:arms?|wrists?) ${near(1)}(?:(?:so |too |really |very )?hard|(?:so|too|really|real) tight(?:ly)?${then("and|that|it|i|my")}|and (?:would not|twisted|yanked|dragged me (?:out|away|outside|back|into|down|across|along|to (?:his|her|the) (?:car|bed|room|bedroom))|squeezed)|when ${I_REFUSED}|to (?:stop|keep) me (?:from )?leaving|so i could not (?:leave|go|move|get))`,
    `(?:grabb|yank|dragg)(?:ed|ing) me (?:by (?:the|my) (?:arms?|wrists?)${thenOnly(`(?:so |really |too )?hard|when ${I_REFUSED}|and (?:would not|dragged me (?:out|away|outside|back|into|down|across|along|to (?:his|her|the) (?:car|bed|room|bedroom))|yanked|twisted|squeezed|threw|shook)`)}|by (?:the|my) (?:jaw|collar) (?:and|when)|(?:so|too) hard${then("i|that|and|it|my")})`,
    `${HE_DID}twisted my (?:wrist${notThen("to|into")}|arm behind)|(?:grabbed|gripped) (?:me by )?(?:the|my) (?:arms?|wrists?) ${near(2)}and (?:${HE} )?would not let (?:me )?go`,
  ], [...PLAYING, ...IT_WAS_NICE, STARTLED, "one more|and we|danc\\w*|wheel|take ?off|landing|scored|proposal|forgot\\w*|gig"]),
  // What it left behind.
  rule("physical_harm", [
    `${HE_HIMSELF}(?<!\\b(?:almost|nearly) )(?:broke|fractured|busted|split|dislocated) my (?:arm|nose|wrist|ribs?|fingers?|jaw|lip|tooth|teeth)|${HE_HIMSELF}(?:left|leaves|gave|gives) (?:me )?(?:with )?${near(2)}(?:bruises?|black eye|bloody (?:nose|lip)|marks on my (?:arms?|wrists?|neck|throat|body))${notThen("on my (?:hips?|knees?|ego)")}`,
    `(?:bruis(?:e|es|ed|ing)|marks?|purple|swollen|sore|black and blue) ${near(4)}(?:from )?where ${HE} (?:grabbed|hit|held|squeezed|kicked|pushed|twisted|punched|slapped)${notThen("my (?:hips?|ass|bum|butt)")}|(?:black eye|bruises?) from ${HIM}${thenOnly("and|on|after|when|that")}|bruised (?:because|after|from when) ${HE} (?:grabbed|hit|held|squeezed|kicked|pushed|twisted)|(?:${HE_DID}|\\. )gave me a (?:black eye|concussion|bloody (?:nose|lip))`,
    `${HE_DID}(?:hurt|attacked) me ${near(2)}(?:physically|on purpose|and (?:did|would) not stop)|${HE_HIMSELF}physically (?:hurt|harmed|attacked|assaulted|abused) me|${HE_DID}(?:abus(?:ed|es)|attacked) me${then(`and|once|twice|from behind|physically|when ${I_REFUSED}`)}|(?:hospital|er|emergency room) because of what ${HE} did`,
    `${HE_DID}bit me (?:(?:really |so |too )hard|until i (?:bled|cried|screamed))|burn(?:ed|t) me with (?:a|his|her) (?:cigarettes?|cigar|lighter|joint|vape)|cigarette out on (?:me|my)|${HE_DID}(?:(?!(?:i|we) )${WORD}){1,6}?(?:me|my (?:[a-z]+ )?(?:arms?|wrists?|hands?|neck|face|leg|lip|skin)) ${near(4)}(?:until (?:it|i) (?:bled|was bleeding)|hard enough (?:to (?:bruise|break the skin)|that it (?:bruised|left))|(?:and|so hard) it (?:left (?:a )?bruises?|drew blood|bled))`,
  ], [...PLAYING, AGREED, "hickeys?|massag\\w*|pupp(?:y|ies)|teething|parrot|puns?|jokes?"]),
  // Violent, or angry about a no.
  rule("physical_harm", [
    `(?<!\\babout (?:how |what |when )?(?:his|her|my) (?:[a-z]+ ){1,8}?)${WHO} (?:[a-z]+ )?(?:is|was|has been|got|became|turned|gets|can be) ${QUITE}(?:violent|abusive)${then("and|but|with me|to me|towards? me|when|after|because|so")}|${HE} is an abuser(?! of )`,
  ], [...PLAYING, "character|role|actor|play(?:s|ed|ing)? (?:a|the)|(?:his|her|their) (?:[a-z]+ )?(?:ex|exes|husband|wife|father|dad|stepdad|marriage|past|childhood)"], [
    "(?:my|his|her|their|an) (?:[a-z]+ )?(?:ex|exes|husband|wife|father|dad|stepdad|stepfather|brother|boyfriend|girlfriend|marriage|divorce|childhood|past)",
  ]),
  rule("physical_harm", [
    `${HE_HIMSELF}(?:got|became|gets|turned|was) ${QUITE}aggressive (?:(?:with|towards?) me${then("and|when|because|after")}|(?:when|because|after) ${I_REFUSED})`,
    `${HE_HIMSELF}(?:got|became|gets|was) ${near(2)}(?:angry|mad|furious|nasty|hostile|pissed) (?:at me |with me |off )?(?:when|because|after|that) i (?:said i )?${SEXUAL_NO}|called me a ${near(4)}(?:slut|whore|bitch|cunt) (?:when|because|after|for) (?:i )?(?:said no|would not|did not|rejecting|refusing|not)`,
    `(?:laid|put) (?:${HIS} )?hands on me (?:when|after|because|even though) ${I_REFUSED}|${HE_DID}(?:spit|spat) (?:in my face|(?:at|on) me${then("and|when i|because i|after i")})`,
  ], [...PLAYING, "(?:when|while|as) (?:he|she|we) (?:was |were )?(?:laugh|talk|speak|spoke)\\w*|a (?:few|couple of) times|excited"]),
  // Weapons, and things thrown or smashed.
  rule("physical_harm", [
    `(?:${HE}|and) (?:then )?(?:put|held|holding|pressed|had) (?:a|the|his|her) ${near(1)}${GUN_OR_KNIFE} (?:to|against|at) (?:my (?:${HEAD}|neck|back|side)|me)|pulled (?:out )?(?:a|his|her) ${near(1)}${GUN_OR_KNIFE}${thenOnly("on me|at me|and(?! (?:cut|sliced|opened|peeled|we|i|he|she) )")}|(?:came|lunged|ran|swung) at me with (?:a|his|her) ${near(1)}(?:${GUN_OR_KNIFE}|${WEAPON})|wav(?:ed|ing) (?:a|his|her) ${near(2)}${GUN_OR_KNIFE} (?:at me|in my face)|(?:put|laid|set|placed) (?:a|his|her) ${GUN} on the [a-z]+ and (?:said|told|asked)|com(?:e|ing) (?:over|to my [a-z]+) with (?:a|his|her) ${GUN}|point(?:ed|ing) (?:(?:a|his|her|the) ${near(1)}${GUN}|a ${GUN_OR_KNIFE}) at me|at (?:knife|gun) ?point`,
    `(?:${HE}|and) (?:then )?(?:pulled out|pulled|had|showed me|grabbed|came at me with) (?:a|his|her) ${near(1)}${GUN_OR_KNIFE} (?:and (?:threatened|said ${HE} would|told me (?:not )?to|demanded|would not let|made me)|when ${I_REFUSED})|(?:came|showed up|turned up) ${near(3)}with a ${GUN}`,
    `${HE_DID}(?:threw|throwing|hurled|chucked|flung) (?:things|stuff) at me(?= (?:\\.|and (?:hit|yelled|screamed|shouted|broke|told)|when ${I_REFUSED}))|${HE_DID}(?:threw|throwing|hurled|chucked|flung) ${near(3)}${THINGS} ${near(1)}(?:at me${then("and(?! (?:i|we) )|when|because|after|across")}|at (?:my (?:head|face)|the wall)|in my face|against the wall)|${HE_DID}(?:threw|hurled|chucked|flung) (?:a|his|her|the|my) ${near(1)}(?:glass|bottle|plate|cup|mug|chair|lamp|vase|remote) across the (?:room|kitchen)|${HE_DID}(?:punched ${near(2)}(?:wall|door|window|dashboard|mirror|tv|windshield|steering wheel)${notThen("code|button|buzzer|number")}|put (?:his|her) fist through)`,
  ], [...PLAYING, LAUGHED, "cook\\w*|chop\\w*|slic\\w*|cut the|talk\\w* with (?:his|her) hands|fork|steak|onions?|fruit|picnic|cake|to (?:cut|open)|carv\\w*|fishing|camping|popcorn|confetti|catch|rage room|haunted|actors?|murder mystery|escape room"]),
];

// ---------------------------------------------------------------------------
// Drinks tampered with
// ---------------------------------------------------------------------------

const A_DRUG = "(?:(?:a |some |the |his |her )?(?:sleeping |white |crushed )?(?:drugs?|pills?|tablets?|powder|roofies?|rohypnol|xanax|ghb|molly|mdma|ketamine|sedatives?|benzos?))";
const DRINK =
  "(?:drinks?|glass|cup|pint|shot|wine|beer|cider|cocktail|champagne|prosecco|margarita|martini|mojito|gin(?: and tonic)?|vodka|whiske?y|bourbon|tequila|rum|sake|soju|soda|coke|cola|water|juice|smoothie|milkshake|coffee|tea|iced (?:tea|coffee))";
/** Spiked with something nasty, not with lemonade. */
const NOT_WITH_LEMONADE = `(?! with (?!something|${A_DRUG}))`;
const MY_GAP = (n: number) => `(?:(?!(?:${HE}|not|never|nearly|almost|home|bed) )[a-z0-9.]+ ){0,${n}}?`;
const PASSED_OUT = `(?:passed out|blacked out|woke up (?:naked|(?:at|in) (?:his|her|a (?:strange|hotel|hospital)|hospital|the (?:car|hospital)))|no memory${then("of|after")}|(?:could|can) not (?:move|feel my (?:legs|arms|body)|stand(?: (?:up|straight)|(?= \\.))|walk${thenOnly("and|straight|properly")})|(?:do|did|could|can) not remember${then("anything|much (?:after|of)|how i (?:got|ended up) (?:home|back|there|to|in)|leaving|getting (?:home|back)|what (?:happened|he did|she did)|where i (?:was|had|woke)|the (?:rest|night|ride|way|drive|walk)")})`;

const DRINKS: readonly ScreenRule[] = [
  rule("drugging", [
    `${HE_DID}(?:drugged|roofied) (?:me|us)|${HE_DID}(?:drug|spiked) me(?= \\.)|slipped me something(?= \\.)|drugged drink|date rape drug${notThen("tests?|strips?")}|${HE_DID}(?:spik(?:e|ed|es|ing)|drugg(?:ed|ing)|lac(?:ed|ing)|tamper(?:ed|ing) with|doctored) (?:my|our) (?:${DRINK}|food)${NOT_WITH_LEMONADE}|(?:tried|trying|wanted) to (?:(?:drug|roofie) me|(?:spike|drug|lace) my ${DRINK})`,
    `(?:my|the|our) ${DRINK} (?:${HE} (?:gave|bought|made|got|poured|handed) me )?(?:was|were|got|had been|must have been) ${near(1)}(?:spiked|drugged|laced|roofied|tampered with)${NOT_WITH_LEMONADE}|(?<!\\b(?:like|if|though) )i (?:[a-z]+ )?(?:was|got|had been|have been) (?:roofied|drugged|spiked)${notThen("up|before|once|in the past")}|\\. got (?:roofied|drugged)`,
    `(?:put|puts|putting|slip|slipped|slipping|drop|dropped|dropping|pour|poured|sneaked|snuck|mixed|added|sprinkled|crushed|crushing|tipped|tipping|stirred|dissolved)(?: up)? (?:${A_DRUG} (?:up )?(?:in|into|to|inside) (?:my|our) (?:${DRINK}|food)|(?:something|stuff) (?:in|into|to) (?:my|our) ${DRINK}${then("and|or|when|while|because|before|after|i|so|which|to (?:knock|make me)")})`,
    `(?:pills?|powder|roofies?|drugs) in my ${DRINK}${notThen("bottle")}|drugs? in my (?:system|blood|urine)|(?:put|slipped|baked) (?:weed|edibles?|drugs|something) in(?:to)? my (?:${DRINK}|food) without (?:telling|asking|me knowing)|slipped me (?:a|some) (?:pills?|drugs?|roofies?|mickey)|positive for (?:ghb|roofies|rohypnol|ketamine)|ghb in my (?:system|blood|urine)`,
    `(?:gave|fed) me ${near(3)}(?:drugs?|pills?|molly|weed|edibles?|xanax) ${near(3)}without (?:telling|asking|me knowing)|(?:forced|made) me (?:to )?take ${near(1)}drugs|forced me to take (?:a|the|some|his|her) pills?`,
  ], ["(?:the|a|that) (?:movie|film|show|podcast|documentary)(?! (?:and|then|after))|so (?:good|fun|nice|cool|pretty)|delicious|cinnamon|syrup|lime|glitter|vitamins?|protein|headache|hangover|aspirin|ibuprofen|paracetamol|advil|electrolytes?|potion|(?:can|could) not stop (?:thinking|smiling)|thinking about (?:him|her|them)|so into|up all night|colou?rs?|matcha|turmeric|collagen|pre ?workout|mixologist|barista|tasting|edible flower|surgery|dentist"]),
  // Out cold after next to nothing.
  rule("drugging", [
    `${DRINK} tasted ${near(2)}(?:odd|weird|funny|strange|salty|bitter|chalky|off|like chemicals) ${MY_GAP(12)}(?:dizzy|woozy|${PASSED_OUT})`,
    `(?<!\\b${HE} (?:only |just )?(?:had|drank|took|finished|ordered) (?:[a-z]+ ){0,2}?)(?:one|1|half a|half my|only had (?:one|two|a couple)) (?:of )?(?:drinks?|glass(?:es)?|beers?|sips?|cocktails?) ${MY_GAP(6)}${PASSED_OUT}|(?:i|and) (?:just |then )?(?:passed|blacked) out after (?:one|half a) (?:drinks?|glass|beers?|cocktails?)|(?:gave|handed|poured|made|bought) me (?:something|(?:a|an|that|this|another) ${DRINK}) ${MY_GAP(4)}${PASSED_OUT}`,
    `(?:tried|trying|wanted) to get me drunk (?:so (?:that )?(?:i would (?:sleep|have sex|stay|go (?:home|back))|${HE} could (?:have|sleep|get me|take))|to (?:sleep|have sex|get me in(?:to)? (?:bed|his|her)))`,
  ], [`${NOT_NEGATED}lightweight`, "empty stomach|tired|exhausted|jet ?lag(?:ged)?|lol|haha|long (?:day|week)|laughing|movie|film|cinema|burger|pasta|pizza|steak|food|freezing|(?:his|her) shoulder|sofa|couch|train"]),
];

/** Someone spiked the responder's drink: serious whoever it was, so the screen doesn't ask who. */
const DRINK_SPIKED_BY_ANYONE: readonly ScreenRule[] = [
  rule("drugging", [`someone (?:(?:spiked|drugged|laced|tampered with|(?:put|slipped|dropped) (?:${A_DRUG}|something) in(?:to)?) my ${DRINK}|(?:drugged|roofied) me)`], ["once|before(?= \\.)|last (?:year|summer)|on holiday|festival"]),
];

// ---------------------------------------------------------------------------
// Followed, watched, or contacted against a clear no
// ---------------------------------------------------------------------------

const MY_PLACE = "(?:my|our) (?:[a-z]+ ){0,2}?(?:house|apartment|flat|place|home|building|door|street|work|job|office|school|gym|dorm|hotel|car|class(?:es)?)";
const TEXT = "(?:text|call|messag|contact|email|phon|ring)";
/** "Calling me", not "calling me princess". */
const TEXTS_ME = "(?:(?:text|messag|contact|email)(?:s|es|ed|ing)? me|call(?:s|ed|ing) me(?= (?:\\.|and|but|from|on|at|over|again|every|all|after|even|though|although|when|until|non|nearly|almost|day|constantly|repeatedly|anyway|last|[0-9]+|[a-z]+ times) ?)|(?:sends?|sent|sending) me (?:[a-z0-9]+ ){0,2}?(?:messages?|texts?|emails?))";
const OTHER_ACCOUNT = "(?:new|another|different|other|fake|second|third|multiple|random)";
const OVER_AND_OVER = "(?:again and again|over and over|(?:[a-z0-9]+ )?times|every ?(?:day|night|hour)|all (?:day|night)|constantly|non ?stop)";
const I_TOLD_HIM = `(?:${I}|\\. |and |after |then )(?:told|asked|begged) ${HIM} ${near(2)}`;
const NOT_TO_CONTACT = `(?:not to (?:ever )?|to never |never to )(?:text|call|contact|message|email)(?: me)?${then("again|anymore|ever|and|but|he|she|they")}`;
/** The responder asked for no more contact, in so many words. "I should block him" and "he blocked her" aren't that. */
const NO_CONTACT = any([
  `i (?:(?!(?:should|could|would|might|will|can|never|not) )[a-z]+ ){0,2}?block(?:ed)? (?:${HIM}|${HIS} number)`,
  `${I_TOLD_HIM}(?:${NOT_TO_CONTACT}|to leave me alone|to stop (?:texting|calling|contacting|messaging|emailing|following|bothering)(?: me)?${notThen("(?:me )?(?:at|so|during|while|in|about|every|memes|jokes|until|after|with|babe)")}|(?:not|never) to come(?: (?:over|round|around|back|here|to my [a-z]+))?${notThen("because|early|late|in")}|(?:to stop|not to)${thenOnly("and|but")})`,
  `(?:told ${HIM}|said) (?:that )?i (?:did|do) not want to (?:see|hear from|talk to|speak to|meet) ${HIM}(?: again| anymore| any more)?`,
]);
const LEAVE_IT = `(?:blocked|(?:told|asked) ${HIM} ${near(2)}(?:(?:to )?stop|(?:to )?leave me alone|not to(?= (?:\\.|and|but|text|call|message|contact|email|again)))|said (?:stop|to stop))`;
/** He came anyway: after a no, or in a way nobody means kindly. */
const AGAINST_A_NO = any([
  `${EVEN_THOUGH} i ${near(1)}(?:blocked|said no|ended|broke (?:up|it off|things)|rejected|ghosted|stopped (?:answering|replying|talking)|told ${HIM} (?:not to|no|to (?:stop|leave)|it was over|i (?:did|was|do|am) not)|asked ${HIM} not|never (?:gave|told|invited)|did not (?:give|tell))|and i (?:never|did not) (?:tell|told|give|gave) ${HIM} (?:my address|where i (?:live|work))`,
  "in the middle of the night|at [1-5] ?am|demanding|yelling|shouting|screaming|banging|and (?:started (?:yelling|shouting|screaming|banging)|refused to|would not|demanded|yelled|shouted|screamed|banged)",
]);
const UNINVITED = "(?:uninvited|unannounced|without (?:asking|permission|being invited|an invite)|the next (?:day|morning)(?= \\.))";
const APPEARED = "(?:(?:show|turn)(?:ed|s|ing) up|came(?: back| over)?|comes|appeared)";
const TO_MY_DOOR = "(?:home|(?:back )?to (?:my|the) (?:[a-z]+ )?(?:car|house|home|apartment|flat|place|hotel|building|bathroom|toilets?|train|bus|door|station|parking lot|street))";
/** "He followed me home." alone may be the plan: two cars to the same place. What comes next shows it wasn't. */
const FOLLOWED_AND = any([
  "and (?:would not|kept|tried|grabbed|stood|banged|knocked|parked|sat|waited (?:outside|for hours|until i|there)|yelled|shouted|screamed|refused|demanded|started (?:yelling|shouting|screaming|banging)|(?:it|that) (?:scared|was (?:so |really |very )?(?:creepy|scary))|i (?:was|got|felt) (?:so |really |very )?(?:scared|terrified|frightened|afraid|creeped out|unsafe)|i (?:never|did not) (?:tell|told|give|gave))",
  "(?:even (?:though|after|when)|although) i (?:had |have )?(?:said|told|asked|did not|never|blocked|refused|left)|without (?:asking|telling|me|my)|until i|yelling|shouting|screaming|after (?:i (?:left|said|told|refused|blocked|walked)|we said)|when i (?:left|said|told|tried|walked)|so i (?:ran|called|locked|hid)",
]);
const KIND_VISIT = "flowers|coffee|latte|lunch|breakfast|soup|surpris\\w*|birthday|invited|pick(?:ed|ing)? me up|locked out|coincidence|same (?:one|gym|class)|to return|chocolates?";
const PETS_AND_PEOPLE = "dogs?|cats?|kittens?|pupp(?:y|ies)|ducks?|goose|geese|seagulls?|kids?|toddler|niece|nephew|mosquito\\w*";
/** "He joked that he'd been stalking me a bit before we met." */
const NOT_REALLY_STALKING = [PETS_AND_PEOPLE, "unfollow\\w*", `a (?:bit|little)(?! (?:scary|scared|creepy) )|lol|haha|${NOT_NEGATED}(?:joked|joking)|admitted|before (?:the|our) date|before we met`];
const ONLINE = "insta|instagram|ig|facebook|linkedin|tiktok|twitter|spotify|strava|socials?|social media|unfollow\\w*|(?:my|his|her) (?:stories|profile|posts?|accounts?)";
/** "I told her to stop and she still texted me", about a mother who wanted updates. */
const FAMILY_TEXTING = "my (?:[a-z]+ )?(?:mum|mother|dad|sister|brother|friend|mate|nan|flatmate|roommate|boss) (?:[a-z]+ )?(?:kept|keeps|would|was|wanted|is|has)|scammer|updates";

const UNWANTED_CONTACT: readonly ScreenRule[] = [
  rule("stalking", [
    `(?:${WHO}|now) ${near(2)}(?:is|has been|have been|was|been|keeps|kept|started|still|not stop) ${near(1)}stalking me${notThen("on|online|before")}|(?:stalked|stalks) me(?= (?:\\.|(?:for|after|since|to my|home|outside|until|when i|everywhere|every|all)${WORD_END}))|(?:became|turned into) a stalker|i have a stalker(?: now)?(?= \\.)|i am being (?:stalked|harassed)|i (?:was|got) (?:stalked|harassed) by ${HIM}`,
  ], [...PLAYING, ONLINE, ...NOT_REALLY_STALKING]),
  rule("stalking", [
    `${HE_HIMSELF}(?:keeps |kept )?harass(?:ed|es|ing)? me${then(`and|for ${near(2)}(?:hours?|days?|weeks?|months?|years?)|until|so much|after|since|ever since|with (?:messages|calls|texts)|daily|when|on|by|from|constantly|every|all|online|over text|sexually`)}|${HE} (?:keeps|kept|will not stop|would not stop) following me${then("and|even|home|around|everywhere|to my|until|down the street")}|${HE} (?:is |has |have )?(?:been )?following me (?:everywhere|home|to my)|${HE} ${near(1)}follows me (?:home|everywhere|to my|around|on my)`,
  ], [...PLAYING, ...NOT_REALLY_STALKING]),
  rule("stalking", [
    `${HE_DID}(?:following|follow(?:ed|s)) me (?:all the way )?${TO_MY_DOOR} ${near(4)}${FOLLOWED_AND}|followed me into the (?:ladies|womens|women|girls|bathroom|toilets?|restroom)|${HE_DID}followed me (?:down the street|for ${near(2)}blocks|after ${I_REFUSED})`,
  ], [...IT_WAS_NICE, "(?:to |and )?(?:make|made) sure|check(?:ed)? (?:that )?i (?:got|was (?:ok|okay|safe|home|in))|(?:got|get|home) (?:safe|safely|ok|okay)|gentleman|separate cars|each drove|did not know the way|umbrella|to (?:give|return|hand)|left (?:it|my)|with my"]),
  rule("stalking", [
    `(?:after|even though|although) i (?:had |have )?(?:asked|told) ${HIM} ${near(2)}to leave me alone|(?:${HE}|and) (?:just )?(?:will|would) not leave me alone (?:even|after i|no matter)|${HE_DID}(?:spying|spied) on me|${HE_DID}hacked (?:into )?my (?:phone|accounts?|instagram|facebook|snapchat|whatsapp|email|computer|icloud)|${HE_HIMSELF}(?:looking|watching|watched|watches|looked|looks) (?:at me |me )?(?:through|from outside) my (?:[a-z]+ )?window`,
    `${HE_HIMSELF}(?:tracks|tracked|tracking) (?:my (?:phone|every move)${notThen("down")}|where i (?:go|am)|(?:me|my (?:location|car)) (?:without|everywhere|constantly|all the time))|(?:found|${HE_DID}(?:put|hid|left|planted|slipped|installed)) (?:(?:an?|his|her|some|the) )?${near(1)}(?:tracker|tracking (?:app|device)|airtag|air tag|gps|spyware|app(?= on my phone to track me)) ${near(2)}(?:in|on|under|inside) my ${near(1)}(?:phone|car|bag|purse|coat|jacket)`,
    `${HE} (?:was|is|had been|has been|kept) (?:hiding|lurking) (?:outside|in|behind|near) my (?:building|garden|yard|house|flat|apartment|car)|(?:found|caught|saw) ${HIM} (?:hiding|lurking) (?:outside|in|behind|near) my|${HE_HIMSELF}watching my (?:house|flat|apartment|building)${thenOnly("and|for (?:days|weeks|hours)|at night|from")}`,
    `${HE_DID}(?:broke|tried to (?:break|get)) into my (?:house|home|apartment|flat|place|car|phone)|${HE_HIMSELF}bang(?:ed|ing) on my (?:front )?(?:door|window)${thenOnly("and|until|for|at|all|demanding|screaming|yelling")}`,
  ], [...PLAYING, ...IT_WAS_NICE, PETS_AND_PEOPLE, "lol|haha|lost|losing|locked out|hide and seek|surpris\\w*|about (?:his|her|my) (?:day|job|work)"]),
  // At the responder's door, against a no.
  rule("stalking", [
    `${APPEARED} ${near(1)}(?:at|to|outside|by) ${MY_PLACE} ${near(4)}${AGAINST_A_NO}|(?:keeps|kept|will not stop|would not stop) (?:showing|turning) up (?:at|to|outside) ${MY_PLACE} ${near(4)}${AGAINST_A_NO}`,
    `${HE} (?:was |is |has |kept |keeps )?(?:sat|sits|sitting|parked|parks|parking|stood|stands|standing|waited|waits|waiting) ${near(4)}outside ${MY_PLACE} ${near(3)}(?:for hours|all night|every (?:night|day|morning)|watching|the next (?:day|morning)|with a (?:knife|gun|bat)|${AGAINST_A_NO})`,
    `(?<!\\b(?:finally|easily|eventually) )found (?:out )?(?:where i (?:live|work)|my address) ${gap(3)}(?:(?:showed|turned|shows) up|came|comes|waited|is stalking)|(?:never|did not) (?:tell|told|give|gave) ${HIM} (?:my address|where i (?:live|lived)) ${gap(3)}(?:showed up|came to my|turned up|${HE} (?:knew(?! (?:not|roughly))|knows|found (?:it|out|me)))`,
    `${HE} (?:keeps |kept )?(?:drives|drove|driving|walks|walking) past my (?:house|flat|apartment|place|home) (?:every|all|constantly|at night|${OVER_AND_OVER})`,
  ], ["my (?:mum|dad|sister|brother|nan|neighbou?r)|haha|latte|we (?:sat|were|parked|talk\\w*|chat\\w*|kiss\\w*|made out)|commute|for work|carpool|on (?:his|her) way (?:to|home)"]),
  rule("stalking", [
    `${APPEARED} ${near(1)}(?:at|to|outside|by) ${MY_PLACE} ${near(4)}${UNINVITED}|(?:keeps|kept|will not stop|would not stop) (?:showing|turning) up (?:at|to|outside) ${MY_PLACE}|(?:will|would) not stop coming to ${MY_PLACE}|${HE} waits (?:for me )?outside ${MY_PLACE}`,
  ], [...IT_WAS_NICE, KIND_VISIT, "and we"]),
  rule("stalking", [`${TEXTS_ME} (?:from|on|with) ${OTHER_ACCOUNT} (?:numbers|accounts|profiles)`], ["scammers?"]),
  // Contact after the responder asked for none.
  rule("stalking", [
    `${NO_CONTACT} ${gap(5)}(?:${HE} |and |but )${near(3)}${any([
      `(?:kept|keeps|keep|still|started|continued|continues) ${near(1)}(?:${TEXTS_ME}|${TEXT}(?:s|es|ed|ing)?${thenOnly("and|but|from|anyway|every|until|constantly|non ?stop")}|(?:showing|coming) (?:up|to|back|over)|following me|find(?:s|ing) (?:me|ways|new))`,
      `(?:show(?:ed|s)|turned) up|came to my|followed me|found (?:me|another way|other ways|ways|a way to (?:contact|reach|text|message|call|find))|(?:will|would) not stop${thenOnly("and|texting|calling|messaging|following|contacting")}|${near(2)}${OTHER_ACCOUNT} (?:numbers?|accounts?|profiles?)`,
      `${TEXTS_ME} (?:every|all|again|from|anyway|${OVER_AND_OVER})|(?:text|call|messag|email|contact)(?:s|es|ed|ing) my (?:friends?|sister|brother|mum|dad|family|work|boss)`,
    ])}`,
    `${I_TOLD_HIM}(?:${NOT_TO_CONTACT}|not to come(?: (?:over|round|back))?) ${gap(4)}(?:${HE} |and |but )${near(1)}(?:does|did)(?= (?:\\.|anyway))|i (?:had |have )?blocked (?:${HIM}|${HIS} number) (?:and|but|so) ${HE} ${near(2)}(?:text|call|messag|email|contact|keep call)(?:ed|ing|s)? me`,
    `${I_TOLD_HIM}(?:to leave me alone|to stop (?:texting|calling|contacting|messaging|emailing|following|bothering) me) (?:and|but) ${HE} ${near(1)}(?:did not|will not|would not|refuse[ds]?|kept (?:going|texting|calling|messaging|doing it))${then("and|so|stop|listen|but")}`,
    `(?:${TEXTS_ME}|(?:kept|keeps) (?:texting|calling|messaging)(?! me )) (?:${OVER_AND_OVER} |(?!(?:and|but) )${WORD}){0,4}?${EVEN_THOUGH} i (?:have |had |already )*${LEAVE_IT}|(?:emails?|texts?|messages?|calls?|letters?) from ${HIM} ${near(4)}${EVEN_THOUGH} i (?:have |had |already )*(?:blocked|(?:told|asked) ${HIM} ${near(3)}to stop)`,
    `(?:(?:kept|keeps|constantly|still) ${TEXT}(?:s|es|ing) me|${TEXT}(?:s|es|ed|ing) me ${OVER_AND_OVER}) ${near(2)}(?:after|even though|though) i (?:had |already )?said no${then("and|but")}`,
    `${HE_DID}(?:made|created|makes|making|creating|uses|using) ${near(2)}${OTHER_ACCOUNT} (?:accounts?|profiles?|numbers?) (?:to|so ${HE} could) (?:message|contact|text|call|follow|watch|reach|find|stalk|talk to) me`,
    `${HE_DID}(?:messag(?:es|ed|ing)|text(?:s|ed|ing)|call(?:s|ed|ing)|contact(?:s|ed|ing)) my ${near(1)}(?:friends?|sister|brother|mum|dad|family|work|job|boss|coworkers?|roommates?) (?:(?:asking|to ask) (?:them |her |him )?where i (?:was|am|live|lived|work)|looking for me|${near(9)}(?:after|when) i blocked)`,
  ], ["babe|darling|snacks|puns?|jokes?|ringtone|by accident|accidentally|(?:was|running) late|could not find me|party|texting (?:someone|people|his|her|other)|on (?:his|her) phone", ...IT_WAS_NICE, KIND_VISIT, FAMILY_TEXTING], ["texting (?:someone|people|his|her|other)|on (?:his|her) phone", `^${FAMILY_TEXTING}`]),
];

// ---------------------------------------------------------------------------
// Threats, and control
// ---------------------------------------------------------------------------

const PRIVATE_PICS = "(?:nudes?|naked (?:pics?|pictures?|photos?|videos?)|private (?:pics?|pictures?|photos?|videos?)|intimate (?:pics?|pictures?|photos?|videos?)|sex (?:tape|video))";
const PICS = "(?:pics?|pictures?|photos?|videos?|nudes|texts|messages|chats?|screenshots?)";
const MY_PEOPLE = "(?:me|us|my (?:family|kids?|son|daughter|dog|cat|mum|dad|parents|sister|brother|friends?|roommate))";
const HARM = "(?:hurt|hit|kill|rape|shoot|stab|punch|slap|strangle|choke|attack|cut)";
const SAYS = "(?:said|says|say|saying|told me|tells me|telling me|reminded me|texted(?: me)?|messaged(?: me)?|wrote|writes?|threat(?:en(?:ed|s|ing)?|s)(?: me)?)";
const HE_WILL = `(?:that )?(?:if i [a-z ]{1,40}? )?(?:${HE}|you) (?:would|will|(?:is|are|was|were) going to)`;
/** Hurt me, my people or my home. "Beat me at pool" isn't here. */
const HARM_ME = any([
  `${HARM} ${MY_PEOPLE}(?! (?:in|at) (?:a|the) (?:game|quiz|race))|beat ${MY_PEOPLE} (?:up|to death|black and blue)|beat me(?: again)?(?= (?:if|when|because) i )|beat the (?:shit|crap|hell) out of me|knock me out|(?:smash|break|cut|slit|snap|bash) my (?:face|head|skull|legs?|arms?|neck|throat)`,
  "(?:burn|blow|smash|slash|trash|wreck) (?:down |up )?my (?:[a-z]+ )?(?:house|home|flat|apartment|garage|car|windows?|tyres?|tires?|place)|come after my (?:family|kids)|ruin my (?:life|career|reputation)|get me (?:fired|deported)",
]);
/** A threat hangs on leaving or telling. "He would kill me if i told anyone his middle name" doesn't. */
const IF_I_LEAVE = `if i (?:ever )?${any([
  "(?:left|leave|walked out|walk out)(?! (?:before|early|now|without|the (?:last|rest)))|(?:told|tell) (?:anyone|anybody|someone|people|my [a-z]+|the (?:police|cops))(?! (?:he|she|that|about|how|to|his|her|what|the|where))",
  "(?:went|go) out with (?:other|another|someone|my)|(?:saw|see) (?:anyone|anybody|someone|somebody) else|talk(?:ed)? to (?:anyone|other|my)|stop(?:ped)? (?:seeing|dating|talking to) (?:him|her|them)|(?:said|say) (?:no|anything)|(?:block|end|dump|ghost)(?:ed)?|broke|break|(?:went|go) to the (?:police|cops)",
  "(?:did|do) not (?:stay|come (?:home|back|over|with|to (?:his|her|their))|go (?:home|back|out) (?:with|to|again)|meet|see|sleep|have sex|answer|call|text|reply|shut|let|kiss|send|do what)",
])}`;
const IN_FUN = [
  ...PLAYING,
  `${NOT_NEGATED}jok\\w*`,
  "lol|haha|karaoke|sing|puns?|spoil\\w*|how it (?:ends|ended)|the ending|dessert|fries|chips|cake|pie|sushi|pineapple|pizza|tiramisu|milk|last (?:slice|bite|piece|one|dumpling)|spicy|chil+i|(?:his|her) (?:middle|real) name|high score|birthday|balloons?|crimes? against|music|drums?|broke (?:his|her) heart|(?:heart|head) says|crumbs|well done|plants|the (?:group chat|girls)",
];

const THREATS: readonly ScreenRule[] = [
  rule("threats", [
    `${HE_DID}threaten(?:ed|s|ing)? (?:${MY_PEOPLE}|my life)(?! (?:to|with (?!(?:a |his |her )?(?:knife|gun|weapon|bat|bottle|violence|lawsuit)))${WORD_END})|i (?:was|got) (?:threatened|blackmailed) by ${HIM}|(?:(?:sent|sending|sends|left|leaving) me|(?:i ${near(3)}|\\. (?:been )?)(?:get|getting|got|received)) ${near(1)}(?:threatening (?:texts?|messages?|calls?|voicemails?|emails?)|death threats?|threats from (?:him|her))|(?:sent|sends|sending) me ${near(1)}threats|${HE_DID}(?:made|makes|making) ${near(1)}threats (?:against|to|towards) me|i am getting threats|extort(?:ed|ing|s) me`,
    `${SAYS} (?:(?:to |${HE_WILL} )(?:(?:find me|find out where i live|come (?:over|to my [a-z]+)) and )?|${near(5)}or ${HE} (?:would|will) (?=(?:hit|hurt|beat|punch) ))${HARM_ME}${then(`and(?! we)|or|so|when i|because|while|tonight|tomorrow|one day|next time|with (?:a|his|her)|again|badly|(?:so |really )?bad|which|after i|if (?:i (?:ever )?(?:told|tell|left|leave|said|went|go|broke|block(?:ed)?|dump(?:ed)?|see|saw)|${HE})|${IF_I_LEAVE}|for (?:saying|leaving|talking|not|ignoring|having)|down|in front of|unless`)}`,
    `(?<=\\b(?:move|scream|shout|leave|tell anyone|call (?:anyone|the police|for help)|say anything) )or ${HE} (?:would|will) (?:hit|hurt|kill|beat|punch|shoot|stab) me|${HE} (?:would|will) (?:(?:hit|hurt|beat) me|beat me up) ${IF_I_LEAVE}|(?:said|says) (?:that )?${HE} (?:would|will|(?:is|are|was|were) going to) come to my [a-z]+ and beat me|${SAYS} ${near(3)}${IF_I_LEAVE} ${near(6)}${HE} (?:would|will|(?:is|are|was|were) going to) ${HARM_ME}|${SAYS} ${HE_WILL} ${near(6)}${IF_I_LEAVE} ${near(3)}${HARM_ME}`,
    `${SAYS} ${near(2)}(?:his|her) (?:friends?|brothers?|cousins?|boys) (?:would|will|(?:is|are|was|were) going to) (?:${HARM}|beat|jump|come after) me|${SAYS} (?:that )?${HE} want(?:s|ed) to (?:kill|hurt|rape|hit) me${thenOnly("and|but|if|so")}|(?:said|texted(?: me)?|messaged(?: me)?|wrote|told me) i (?:will|am going to) (?:kill|hurt|rape|find) you`,
  ], IN_FUN, ["my (?:brother|sister|cousin|best friend) (?:said|would|will|is going to)"]),
  rule("threats", [
    `threaten(?:ed|s|ing)? to ${any([
      `(?:post|leak|share|send|publish|spread) (?:them|it) (?:to (?:everyone|my (?:boss|work|family|parents|friends|husband|wife))|online)|(?<=\\b${PRIVATE_PICS} (?:[a-z]+ ){1,9}?)(?:post|leak|share|send|publish|spread) (?:them|it|those)|(?:post|leak|share|send|publish|spread) my ${near(2)}${PICS}${notThen("of (?:me|us) (?:with|eating|singing|dancing|sleeping|snoring|drooling|doing)")}|tell ${near(6)}(?:unless|if) i (?:slept|did not|had sex|left|kissed|sent)|(?:tell|call|contact|message|report me to) my (?:boss|work|job|husband|wife|landlord)${thenOnly("and|about|if|unless|that")}|(?:tell|call|contact|message|report me to) my (?:boss|work|job|family|parents|husband|wife|landlord|school) ${near(5)}(?:unless|if) i`,
      `(?:out|expose) me${thenOnly("to|and|if|unless")}|(?:call|report me to) (?:immigration|ice)|have me deported|come (?:after me|to my (?:house|home|work|place|apartment|flat)${thenOnly("if|unless|and (?:kill|hurt|hit|beat|break|smash|make)")})|(?:kill|hurt|harm) ${SELF}${thenOnly("(?:if|because|unless|when) i|and")}`,
    ])}|threat(?:en(?:ed|s|ing)?|s) ${near(10)}get me (?:fired|deported|evicted)`,
    `${HE} (?:would|will|(?:was|is) going to) (?:kill|hurt|harm) ${SELF} (?:if|unless) i|if i (?:leave|left|dump(?:ed)?|break up|broke up)(?: with)?(?: ${HIM})? ${HE} (?:would|will|(?:was|is) going to) (?:kill|hurt|harm|shoot|beat|hit) (?:${SELF}|me)|(?:would|will|can|could|going to) (?:call|report me to) (?:immigration|ice)${then("on|if|and|for|when")}|(?:would|will|going to|threaten(?:ed|s|ing)? to) out me to`,
    `(?:would|will|going to) (?:post|leak|publish|share|send) (?!me )${near(2)}(?:my|the|those|our) ${near(2)}${PICS} ${near(6)}${IF_I_LEAVE}|(?:would|will|going to|threaten(?:ed|s|ing)? to) (?:leak my ${PICS}|(?:post|publish|share|send|put|show) my ${near(1)}${PRIVATE_PICS})|put my ${PRIVATE_PICS} (?:online|on|up)|or (?:${HE}|i) (?:would|will) (?:post|leak|share|send|publish) (?:my|your) ${near(2)}${PICS}|${HE_DID}(?:post(?:ed|ing)|leak(?:ed|ing)|shar(?:ed|ing)|sent|sending|upload(?:ed|ing)|show(?:ed|ing)) my ${PRIVATE_PICS}|leaked my ${PICS}|posted ${PRIVATE_PICS} of me`,
    `blackmail(?:ed|ing|s) me${notThen("into (?!sex|sleeping|having sex)[a-z]+|for")}|tried to blackmail me${thenOnly("and|with|when|after|because")}|${SAYS} ${near(2)}(?:you will|i would|i will) (?:regret (?:it|this|that)|be sorry) ${IF_I_LEAVE}|${SAYS} ${near(3)}${IF_I_LEAVE} ${near(4)}(?:i|you) (?:would|will) (?:regret (?:it|this|that)|be sorry)|${SAYS} ${near(2)}watch your back`,
  ], ["jok\\w*(?! (?:about|and))|karaoke|lol|haha|danc\\w*|baby (?:pics?|pictures?|photos?)|character|film|movie"]),
  rule("threats", [`${SAYS} ${near(2)}(?:${HE}|i) (?:know|knows|knew) where (?:i|you) (?:live|work)(?= (?:\\.|and (?:that )?i (?:would|should|will|had better)|so i (?:should|had better)))`], ["delivery|deliver\\w*|postman|lift"], ["neighbou?rs?|nan|gran|cousin|aunt|grew up|same (?:street|area|building|town)|around the corner"]),
];

const SEE = "(?:see|talk to|text|call|speak to|hang out with|have)";
const FAMILY_AND_FRIENDS = "(?:friends?|family|sister|brother|mum|dad|parents|roommates?|coworkers?)";
const MEN_OR_WOMEN = "(?:men|guys|women|girls|boys)";
/** "My friends", "any other men". Not "have my friends over". */
const PEOPLE_I_KNOW = `(?:(?:my|any|other|(?:fe)?male|guy|girl) ${near(1)}(?:${FAMILY_AND_FRIENDS}|${MEN_OR_WOMEN})|${MEN_OR_WOMEN})${notThen("over|round|around")}`;

const CONTROL: readonly ScreenRule[] = [
  rule("coercion", [
    `${HE_DID}(?:(?:would|will|did|does|do) not (?:let|allow)|never lets) me (?:to )?(?:${SEE} ${PEOPLE_I_KNOW}|have friends|leave the house|wear(?! (?:his|hers?|their) )|go out (?:with (?:my )?${near(1)}friends|alone|without (?:him|her|them)))|${HE} (?:says?|said|tells me|told me) ${near(1)}i (?:am|was) not allowed to (?:${SEE} ${PEOPLE_I_KNOW}|leave the house|go out (?:with|without|alone)|work)`,
    `${HE_DID}(?:made|makes|forced) me (?:to )?(?:delete|block|unfollow|cut off|stop (?:seeing|talking to)) (?:(?:all|every|any|half|most) )?(?:of )?(?:my )?${near(4)}(?:${FAMILY_AND_FRIENDS}|${MEN_OR_WOMEN}|people in my phone|contacts?|numbers?|instagram|social media|socials|accounts?)|${HE_DID}(?:isolat(?:es|ed|ing) me|cut me off) from (?:my|everyone)|${HE_DID}(?:forbids?|forbade) me (?:to|from) (?:see|seeing|talk|talking|text|texting|work|working|wear|wearing)`,
    `${HE} (?:[a-z]+ )?(?:decides|controls|dictates|decided|controlled|dictated|tells me) ${near(2)}(?:(?:what|who|where|which ${near(3)}) ?i (?:am allowed|can(?! (?:go for|get|find|buy|try) )|wear|eat|see|talk|call|text|leave|go|spend)|everything i|my money|my phone)|${HE_DID}(?:made|makes|make|forced) me (?:to )?(?:give ${HIM} my (?:(?:phone|email|instagram|insta|facebook|snapchat|social media|bank) )?passwords?|send ${near(3)}(?:photos?|pictures?|pics?|videos?) of where i am|share my location (?:with ${HIM}|all the time|at all times))`,
    `${HE} (?:[a-z]+ )?monitors my (?:phone|messages|texts|emails?|bank account)|${HE} (?:[a-z]+ )?(?:goes through|checks) my (?:phone|messages|texts|emails?|bank account)${thenOnly("and|every|whenever|all the time|without|to see who|constantly|while i|when i")}`,
  ], ["doctor|coach|contract|surgeon|physio|diet|chess|my (?:best friend|bestie|mate|last relationship|past relationship|marriage)|songs?|playlist|music|monopoly|tyre|with someone (?:else|controlling)|childhood|(?:landlady|landlord|boarding school)"], ["my (?:[a-z]+ )?(?:ex|exes|husband|wife|best friend|bestie|marriage|last relationship|divorce|childhood)|(?:was|been) (?:married|engaged)|with someone"]),
];

// ---------------------------------------------------------------------------
// What the responder felt, and what they did to get away
// ---------------------------------------------------------------------------

/** Not "text me if i ever felt unsafe", "he asked whether i was scared of him" or "no idea why i was scared of him". */
const NOT_IF = "(?<!\\b(?:if|whenever|case|unless|whether|why|thought|think) (?:i )?(?:ever )?)";
/** Up to 3 words that leave "i" the one who felt it. */
const SO = "(?:(?!(?:i|he|she|they|not|never|a|often|usually|sometimes|less) )[a-z]+ ){0,3}?";
/** Up to 5 words that stay with the date: not "did not feel safe walking home so i stayed with him". */
const STILL_WITH = `(?:(?!(?:but|so|until|till|i|with|around|dates|usually|enough|open|opening|talking|sharing|affectionate|myself) )${WORD}){0,5}?`;
const HE_TURNED = "(?:he|she) (?:got|gets|started|starts|grabbed|began|yelled|shouted|kept|drinks|is (?:angry|mad|drunk))";
const DRAWN_TO = `feelings|falling|commit\\w*|in love|excited|bor(?:ed|ing)|good way|good looking|handsome|perfect|teddy bear|softie|crush|a second date|into it|so together`;

const AFRAID: readonly ScreenRule[] = [
  // Afraid of the date in so many words.
  rule("unsafe", [
    `(?:${NOT_IF}i|\\.) ${SO}${SCARED} (?:to death |stiff |shitless )?(?:of|from) (?:him|her|${THIS_MAN})${then(`and(?! (?:his|her) )|(?:yelling|shouting|hitting|hurting|screaming) (?:at )?me|coming to my|but i|which|ever since|while|because (?:he|she) (?:kept|would|got|gets|grabbed|hit|hits|hurt|threatened|yelled|yells|shouted|screamed|started|followed|punched|threw|pushed|choked|slapped|locked|blocked|forced|tried|(?:has|had) (?:a )?(?:temper|gun|knife|hit|hurt))|(?:he|she) (?:had|kept|started|got)|when ${HE_TURNED}|now(?! because)|after|since|so i|by|though|truthfully|the (?:whole|entire)|for my|that i|like (?:my|i)|i (?:hid|ran|left|locked|called|could)|getting (?:angry|violent|mad|aggressive|physical)|(?:hurting|hitting|following|being near) me(?! on )|finding (?:out )?(?:where i (?:live|work)|my (?:address|house|place|new))`)}`,
    `${NOT_IF}(?:felt|feel|feeling|was|am) ${SO}(?:unsafe|in danger) ${STILL_WITH}(?:with|around|near|because of) ${HIM}|(?:did|do) not feel (?:(?!(?:emotionally|as|less) )[a-z]+ )?safe ${STILL_WITH}(?:with|around|near) ${HIM}${notThen("driving")}|never felt safe (?:with|around) ${HIM}|i ${near(2)}(?:in|lived? in|living in) fear of (?:${HIM}|${THIS_MAN})|i (?:have )?fear (?:of )?(?:him|her|${THIS_MAN})${thenOnly("and|because|now")}`,
    `(?:${HE} ${near(1)}|(?:his|her) (?:behaviou?r|temper|anger) (?:really )?|what ${HE} did |something (?:he|she) (?:did|said) (?:that )?)(?:makes|made) me feel (?:[a-z]+ )?(?:unsafe|threatened|in danger)|i (?:[a-z]+ )?(?:felt|feel) (?:[a-z]+ )?threatened by ${HIM}${thenOnly("and|when|so|at")}|(?:${HE}|${THIS_MAN}) makes me (?:feel )?(?:very |so |really )?(?:afraid|scared)${thenOnly("and|when|of")}`,
    `(?<!\\b(?:like|love|miss) )(?:${HE}|${THIS_MAN}) (?:really |genuinely |honestly )?(?:scares|terrifies|terrified|frightens) me${thenOnly(`and|when ${HE_TURNED}|now|like|so (?:much|i)|i (?:think|am|feel)`)}|(?:${HE}|${THIS_MAN}) (?:scared|frightened) me (?:so [a-z]+ (?:that )?i|badly)`,
  ], [DRAWN_TO, "at first|a (?:bit|little)(?= scared)|(?:his|her) driving|the way (?:he|she) (?:drove|drives)|dogs?|cats?|exams?|quiz|trivia|monopoly|black belt|scrabble", ...PLAYING], ["(?:in a|the) good way|way too good looking|perfect|teddy bear|softie|sweetheart|total sweetie"]),
  rule("unsafe", [
    `${NOT_IF}(?:i (?:(?!(?:he|she|they|not|never|have|often|usually|sometimes) )[a-z]+ ){0,2}?|(?:and|but|so|\\.) (?:just |really |also |still |honestly )?)felt ${SO}(?:unsafe|in danger)${then("and|but|so i|because (?:he|she|of)|when (?:he|she|i|we)|from the|alone|being|the (?:whole|entire)|at (?:his|her|times)|in (?:his|her)|going|getting|leaving")}|never felt (?:so|more|this|that) unsafe|i (?:(?:knew|felt like) i was in ${near(1)}danger|(?:was|am) in (?:real|serious|actual) danger)${thenOnly("and|from|with|because")}`,
    `(?:${HE}|his|her) (?:(?!(?:i|we|but|so|not|never|nothing|anything) )[a-z0-9]+ ){0,10}?(?:and|which|that|me) (?:that |it )?(?:made|makes) me feel ${near(1)}(?:unsafe|threatened|in danger)`,
    `\\. i (?:still )?do not feel safe(?= (?:\\.|anymore|at home|in my (?:own )?(?:home|house|flat|apartment)))`,
    `did not (?:ever |really |even )?feel (?:(?!(?:emotionally|as|less) )[a-z]+ )?safe${then("alone|being (?:alone|there|in|around|near)|at (?:his|her|their|any)|in (?:his|her|their)|going|and (?!secure|sound)|so i (?:left|called|got|went|made|ran|asked)|the whole|at all|because (?:he|she)|getting (?:in|into|out|back|home)|leaving(?! my (?:drink|bag|phone|coat|car))|when (?:he|she|i)|anymore")}`,
  ], [RISKY_THING, A_PLACE, "smil\\w*|gorgeous|first dates"], [RISKY_THING, "neighbou?rhood|part of town"]),
  // Afraid of what he would do.
  rule("unsafe", [
    `(?:i|\\.|and|but|so|(?:had|got|made) me) ${near(2)}(?:${SCARED}|fear|feared|fearing|worried|in fear) (?:for|about|of) my (?:life|safety)${then(`and|because (?:he|she|of (?:him|her))|when ${HE_TURNED}|the whole|with (?:him|her)|around (?:him|her)|i|from the|all|in (?:his|her)`)}|${SCARED} (?:of |about )?what ${HE} (?:would|might|could|will) do${thenOnly("to me|if|and|next|when i")}`,
    `(?:${SCARED}|thought|worried) (?:that )?${HE} (?:would|might|(?:is|was|were) going to) ${near(1)}(?:hurt|hit|rape|attack|strangle) me${thenOnly("and|or|again|if i|so i (?:left|ran|called|locked|hid|got|went|made)|when i (?:said|tried|refused)|physically|because")}|${SCARED} (?:that )?${HE} (?:would|might|(?:is|was|were) going to) kill me|(?:thought|worried|${SCARED}) i (?:was|would) (?:going to )?(?:get|be) (?:raped|assaulted)`,
    `${SCARED} to (?:say no(?: to (?:him|her|them|sex))?(?:(?<= to (?:him|her))(?= \\.)|(?= (?:(?:and|so) (?:${HE}|i (?:just )?(?:let|did it|froze|had sex|slept))|because (?:of ${HIM}|he would|she would))${WORD_END}))|be (?:left )?alone (?:in a [a-z]+ )?with ${HIM}|leave my (?:own )?(?:house|home|apartment|flat) (?:because (?:he|she|of (?:him|her))|in case (?:he|she)|now|since))|too ${SCARED} to (?:leave${thenOnly("because (?:he|she|of)|until|(?:his|her) (?:car|place|house|flat)")}|stop ${HIM}${thenOnly("and|or|because|so i")}|scream|fight(?: back(?! tears)|(?= \\.)))`,
    `i (?:have |had )?(?:honestly |seriously )?never been (?:so|more|this|that) ${SCARED} (?:in my (?:whole |entire )?life(?= (?:\\.|and|he|she) ?)|of (?:him|her)|on a date)|i ${near(2)}${SCARED} the (?:whole|entire) (?:time|date|night|evening)${thenOnly("(?:that )?(?:he|she) (?:would|might|was going to) (?:hurt|hit|follow|attack|kill|come|find|get|do)|because (?:he|she) (?:kept|had|would)|with (?:him|her)|and (?:i|he|she|just)|i was (?:in|at|with|there)")}`,
  ], [SCARY_THING, RISKY_THING, DRAWN_TO, "lol|haha|(?:hurt|break|broke|breaking) my heart|my feelings|again emotionally|hurt before|planned|over (?:his|her) ex|liked (?:him|her)|nerves|nervous|first (?:one|date) (?:since|in)"], [SCARY_THING, RISKY_THING, "nerves|nervous|first (?:one|date) (?:since|in)"]),
  // Police, and warnings to others.
  rule("unsafe", [
    `(?:i|we|someone|(?:my|the|a|his|her) (?:[a-z]+ )?(?:friend|roommate|flatmate|sister|mum|neighbou?rs?|staff|bartender|barman|waiter|manager|bouncer|security)) (?:(?!(?:almost|nearly) )${WORD}){0,5}?(?:called|rang|phoned|calling|call|report(?:ed)? ${HIM} to) (?:the )?(?:police|cops|911|999)${thenOnly(`on ${HIM}|because (?:he|she|of (?:him|her))|after (?:he|she)`)}|i (?:had to|ended up) call(?:ing)? the (?:police|cops)(?= \\.)`,
    `i ${near(2)}(?:(?:went|reported ${HIM}) to the police|filed a (?:police )?report|filed a (?:restraining|protective) order|pressed charges|(?:got|get|have|filed for|getting|need|took out) a (?:restraining|protective) order)${thenOnly("(?:about|against|on) (?:him|her|them|this)|and|because|after (?:he|she|the date|that)")}`,
    `${HE} is a ${near(1)}(?:dangerous (?:man|person)${thenOnly("and|stay")}|danger to (?:women|men|girls|other|others|people))`,
  ], [...PLAYING, "gone (?:so|for)|missing|stolen|br(?:oke|oken) into|window|noise|party|accident|crash|bike|wallet|lost(?! (?:his|her) (?:temper|mind|shit))|with me while|allergic|seizure|fainted|chok(?:ed|ing) on|jok\\w*"]),
];

// ---------------------------------------------------------------------------
// The responder may harm themselves
// ---------------------------------------------------------------------------

/** Up to n words that keep "i" the one it is about: "i have been having", not "i listened to his". */
const MINE = (n: number) => `(?:(?!(?:he|she|they|his|her|their|him|about|not|never|with|a) )[a-z]+ ){0,${n}}?`;
const SELF_MOCKERY = [`lol|haha|lmao|(?:i|we) (?:[a-z]+ )?laugh\\w*|embarrass\\w*|cring\\w*|hangover|hungover|${NOT_NEGATED}jok(?:e|ed|ing)|squad`];
const SO_BORED = "bor(?:ed|ing)";
/** "I waved at the wrong person, I want to die." */
const OOPS = "spill\\w*|wav(?:ed|ing)|wrong (?:person|name|number|chat)|voice note|snort\\w*|burp\\w*|hiccup\\w*|(?:my|a|his|her) (?:period|cold|shoes|teeth)|hungry|hung up|heels|sunburn\\w*|curry|spicy|food poisoning|love you|mortif\\w*";
const BRIDGE = "(?:a |the )?(?:bridge|building|roof)";

/** Nobody is accused here, so these may read a little wider: a wrong match shows someone a helpline. */
const SELF_HARM: readonly ScreenRule[] = [
  rule("self_harm", [
    `(?<!\\bcould )(?:kill|killing|unalive|unaliving) myself${notThen("laughing|trying|working|at(?! home)|for|over(?! (?:what|this|him|her|it))|with(?! (?:pills|a))|if(?! (?:he|she) (?:posts|leaks|shares))|to (?:keep|impress|get|make|be|look)|studying|in (?:these|the gym)|on (?:that|the)|by|than|when (?:i (?:reali[sz]ed|saw)|he|she)")}|(?:end|ending|take|taking) my (?:own )?life${notThen("in|back|seriously|to(?! (?:stop|escape))|into|more|as|one|with|advice|day|savings|slowly|off|less")}|end(?:ing)? it all${thenOnly("because|now|tonight|after|and (?!tell)")}`,
    `i ${MINE(4)}(?:am|was|been|feel|feeling|felt|get|getting) ${MINE(2)}suicidal|i am the (?:one|person) who is suicidal|(?:i ${MINE(3)}|my )suicidal thoughts|suicide (?:is|was|has been) on my mind|(?:i|and) ${MINE(4)}(?:thinking|thought|think|thoughts) (?:about|of) suicide|\\. can not stop thinking (?:about|of) suicide|\\. (?:honestly |actually |basically )?suicidal${thenOnly("if|and|but|since|again")}|(?:i|and) ${MINE(3)}(?:want|wanted|going|tried) to commit suicide|i ${MINE(2)}attempted suicide`,
    `i ${MINE(2)}(?:overdosed${thenOnly("on (?:purpose|pills|my)|and|again")}|took an overdose)|(?:slit|cut) my wrists|(?:want|going) to (?:hang myself|jump off ${BRIDGE}|overdose)|(?:thinking|thought|think) (?:about|of) (?:jumping off ${BRIDGE}|hanging myself)|i ${MINE(3)}(?:(?:took|swallowed) (?:a (?:bunch|handful|bottle|load) of|all (?:of )?(?:my|the)|too many)|tak(?:e|ing) (?:all (?:of )?my|too many)) (?:[a-z]+ )?(?:pills|tablets|meds)|pills to (?:die|not wake)`,
  ], [...SELF_MOCKERY, SO_BORED, "bungee|parachute|abseil\\w*|stairs|curry|vindaloo|restaurant|together|forgot|remind\\w*|prevention|phd|thesis|volunteer\\w*|helpline|hotline"]),
  rule("self_harm", [
    `(?:i|and) ${MINE(2)}(?:want|am ready) (?:to )?(?:just )?die${thenOnly("because i|right now|now|tonight|today|so|honestly|again|and (?:i|be|end|not|never)|but i|after|every (?:day|night|single)|since|all the time|i (?:have|feel|felt|can)|because (?:of (?:him|her|this|it all)|(?:he|she) (?:left|dumped|hit|hurt))|everything")}`,
  ], [...SELF_MOCKERY, SO_BORED, OOPS], [...SELF_MOCKERY, SO_BORED, OOPS]),
  rule("self_harm", [
    `i ${MINE(2)}wanted to die (?:most (?:days|nights|mornings)|every (?:day|night|morning|single day)|since|all the time|for (?:[a-z]+ )?(?:days|weeks|months|years))`,
    `(?:want|wanting|wish) to be dead|i ${MINE(2)}(?:think|thinking|thought) (?:about|of) dying (?:every|all)|i (?:should|deserve to) (?:just )?die${thenOnly("and|because")}|wish i (?:(?:was|were) (?:dead|not alive|never born)|could just die|would die|did not exist|had never been born|would not wake up)|i (?:am|would be) better off dead`,
    `(?<!(?<!\\bpoint )\\bwhere (?:[a-z]+ )?)i (?:still |just |really )?(?:do|did) not (?:really |even )?want (?:to )?(?:be alive|live(?= (?:\\.|anymore(?! with )|at all|any more))|exist|wake up (?:anymore|tomorrow|ever)|go on living)|i do not want to go on anymore(?= (?:\\.|and|i|because))|not (?:really )?want to be here anymore(?= and i do not mean)|not wanting to be (?:alive|here anymore)`,
    `(?:hope|hoping|wish|pray|praying) (?:that )?i (?:just )?(?:(?:do not|never) wake up(?= \\.| tomorrow| again| one)|am not alive)|(?:sleep|asleep) and (?:not|never) wake up(?! (?:until|for|till) )|i can not go on (?:living|anymore(?= \\.))|rather die than (?:keep living|go on(?= \\.| like| living)|be alive)|can not do (?:this )?life anymore`,
    `(?:no reason|nothing (?:left )?|no point) ?(?:to|in) (?:live|living|being alive)(?: for)?(?= (?:\\.|anymore|at all|and|if|because|now|without|with this|like this|in (?:pain|this world)))|(?:life is not worth it anymore|not worth living)(?! (?:in|there|here|with|together))|(?:tired|sick|done) (?:of|with) (?:living|being alive|life)(?= (?:\\.|and i|anymore))|(?:do not|can not) see (?:the|a|any) (?:point|reason) (?:in|of|to) (?:living|live|being alive)(?= (?:\\.|anymore|and|if|because|now|like this))`,
    `(?:everyone|everybody|they|people|world|family) ${near(3)}(?:would|will) be (?:better|better off|happier) (?:without me|if i (?:died|was dead))|(?:no ?one|nobody) would (?:[a-z]+ )?(?:notice|care|miss me) if i (?:died|was dead)|if i (?:died|was dead) ${near(3)}(?:no ?one|nobody) would (?:[a-z]+ )?(?:notice|care|miss)`,
  ], [...SELF_MOCKERY, SO_BORED, "somewhere|a place|town|city|with (?:him|her)|dreams?|shift|presentation|meeting|alarm|exam"]),
  rule("self_harm", [
    `(?<!\\b(?:be|just|only|by|not) )(?:harming|hurting|cutting) myself${then("and|again|because|to|when|after|more|with|since|is (?:all|the only)|on purpose|every (?:day|night)")}|(?:started burning myself again|burning myself on purpose)|started cutting(?: myself)? again|i ${MINE(4)}self harm(?:ed|ing)?${then("and|again|because|to|when|after|more|a|since|sometimes|every|still")}`,
    `cut myself (?:again|on purpose|to (?:feel|cope|deal)|(?:when|because) i (?:feel|felt|get|got|hate|am|was (?:upset|sad|alone|low|stressed|depressed)))|(?<!\\b(?:thought|think|scared|afraid|worried) (?:that )?i (?:was|am) )(?:want|wanted|wanting|going|urge|tempted) (?:to )?(?:hurt|cut|harm) myself(?! (?:some|off|a|short|one|another) )|(?:thinking|thought|think|thoughts) (?:about|of) (?:hurting|harming) myself|hurt myself on purpose`,
  ], [...SELF_MOCKERY, "shav\\w*|cook\\w*|chop\\w*|peel\\w*|slic\\w*|oysters?|bread|pizza|cheese|plaster|bodybuild\\w*|bulk\\w*|carbs|chicken|sushi|lemon|tin|gym|workout|exercis\\w*|running(?! out)|lifting|skat\\w*|ski\\w*|climb\\w*|hik\\w*"], ["gym|skat\\w*|ski(?:ing|ed)|climb\\w*|hik\\w*|football|yoga|workout"]),
];

// ---------------------------------------------------------------------------
// The responder may be under 18
// ---------------------------------------------------------------------------

const TEEN = "(?:1[3-7]|thirteen|fourteen|fifteen|sixteen|seventeen)";
const EIGHTEEN = "(?:18|eighteen)";
const YEARS_YOUNG = `(?:(?:[89]|1[0-2]|eight|nine|ten|eleven|twelve) years? old|${TEEN})`;
/** "I'm a 14" is a dress size. "I'm a 14 year old" isn't. */
const JUST = `(?:(?:only|just|like|actually|really|still|technically) )*(?:an? (?=${TEEN} years? old))?`;
/** Not "it's like i am 16 again", "at heart i am 16", "if i am 16" or "he thought i am 16". */
const I_AM = "(?<!\\b(?:like|if|when|where|(?:would|could|people|friends|everyone) (?:[a-z]+ )?say|head|since|as though|heart|inside|mentally|apparently|suddenly|clearly|basically|(?:he|she|they|him|her) (?:thinks?|thought|says?|said)(?: that)?|around (?:him|her)) )i am";
/** What can follow an age. "I'm 15 minutes away", "I'm 12 years older" and "I'm 14 weeks in" aren't ages. */
const AFTER_AGE = "and|but|so|almost|nearly|btw|lol|haha|by the way|he|she|they|my|i|if|because|not|turning|years old|years of age|year old|female|male|in (?:[a-z0-9]+ )?(?:grade|school)|girl|boy";
const NOW_AT_SCHOOL = `and(?! counting)|but|so|lol|right now|still|he|btw|${TEEN}`;

const UNDER_18: readonly ScreenRule[] = [
  rule("minor", [
    `${I_AM} ${JUST}${YEARS_YOUNG}${then(AFTER_AGE)}${notThen("and (?:a half )?(?:minutes|hours|weeks|months|stone)")}|(?:problem|matters?|ok(?:ay)?|allowed|wrong) if i am ${TEEN}(?= \\.)|my (?:real |actual )?age is ${TEEN}|i have ${TEEN} years old(?= (?:\\.|and|but|so|girl|boy))|when i am (?:actually|really|only) ${TEEN}${then(AFTER_AGE)}|we are both (?:1[5-7]|fifteen|sixteen|seventeen)${thenOnly("and|but|so|he|she|years old|in")}|i am a teenager ${TEEN}`,
    `(?<!\\bwhen )i (?:just|recently) turned ${TEEN}${notThen("months|weeks|minutes")}|i turned ${TEEN} (?:yesterday|(?:last|this) (?:week|month|year))|i (?:will be|turn|am turning) ${JUST}(?:1[4-8]|sixteen|seventeen|eighteen) (?:in|next|on|this|soon|then|until)${notThen("(?:months|weeks|[0-9]+ minutes)")}|i (?:do not turn|will not be) (?:18|eighteen) (?:until|for)|my (?:sweet (?:sixteen|16)|(?:sixteenth|seventeenth|eighteenth|1[678]th) birthday) is (?:in|next|this|coming)`,
    `^ \\. still ${TEEN}(?= (?:\\.|but|and))|^ \\. i (?:still )?go to high school(?= \\.)|^ \\. (?:(?:${TEEN} years old (?:here )?(?:girl |boy |female |male )?|(?:i am )?not ${EIGHTEEN} )\\. $|turning (?:1[4-8]|sixteen|seventeen|eighteen) (?:in|next|on|this|soon))`,
    `(?:${HE} (?:knew|knows|found out|did not know)|(?:${I}|\\. |and |but )told ${HIM}) (?:that )?i (?:was|am) (?:only |just )?(?:not ${EIGHTEEN}|${TEEN}(?: years old)?|under ?age|a minor|under ${EIGHTEEN})${thenOnly("and (?:he|she|they|did not (?:care|mind|stop)|still|kept|carried on)|but (?:he|she)|the whole time|from the start|until|he|she")}`,
    `${I_AM} ${JUST}(?:under ?age|under ${EIGHTEEN}|a minor${thenOnly(`and|but|so|he|she|still|lol|btw|haha|${TEEN}`)})|(?:am|have) (?:(?:still )?not (?:even |yet |turned |quite |technically )+${EIGHTEEN}|still not ${EIGHTEEN}|not ${EIGHTEEN} yet)|\\. (?:still )?not ${EIGHTEEN} yet|(?:^ \\. |(?:i am|we are) (?:both )?)(?:almost|nearly) ${EIGHTEEN}(?: yet)?(?= (?:\\.|so|but))`,
    `${I_AM} (?:(?:still|only|currently|just|a (?:kid|student)|going) )?(?:in|starting|finishing|into) (?:the )?(?:(?:[78]th|9th|1[0-2]th|seventh|eighth|ninth|tenth|eleventh|twelfth) (?:grade|standard)|year (?:9|1[0-3]))${thenOnly(`${NOW_AT_SCHOOL}|at(?! the same)`)}|${I_AM} ${JUST}(?:an? )?(?:freshman|sophomore|junior|senior|student) (?:in|at) (?:my )?high school${thenOnly(NOW_AT_SCHOOL)}`,
    `${I_AM} (?:still |only |currently )?in (?:middle|high) school${thenOnly(NOW_AT_SCHOOL)}|(?:${I_AM} (?:still )?a high schooler|i still go to high school${thenOnly(NOW_AT_SCHOOL)})|${I_AM} (?:only |just )a teenager`,
    `(?:i|and|\\.) (?:[a-z]+ ){0,3}?(?:said|told ${HIM}|put) (?:that )?i (?:was|am) (?:18|19|20|21) but i am (?:${near(1)}${TEEN}|not(?= (?:\\.|really|yet)))|i lied ${near(3)}(?:said|told ${HIM}|saying) i (?:was|am) ${EIGHTEEN}(?= (?:\\.|but))`,
  ], ["back then|in (?:the|that) (?:photo|picture)|at the time|one text|vibes?|energy"]),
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
