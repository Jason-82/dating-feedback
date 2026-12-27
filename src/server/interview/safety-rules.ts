/**
 * The phrases behind the keyword safety screen (safety-screen.ts), over answers that safety-words.ts
 * has put into one spelling ("he would not let me leave", " . " at each sentence end).
 *
 * Plain statements only: "he hit me", "i said no and he kept going". The AI reads every answer too,
 * and it weighs whatever can be read two ways. A wrong match here ends someone's chat, keeps their
 * answers out of reports and puts an innocent person in front of a moderator, so a phrase belongs in
 * this file only if hardly anyone would write it about a harmless date. When in doubt, leave it out.
 * "Kept texting me", "kept touching my arm" and "came on too strong" stay out for another reason:
 * they are ordinary feedback, with lines of their own in the report (src/lib/taxonomy.ts).
 *
 * The screen itself drops a match that is denied ("he never hit me"), long ago, or about someone else.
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
}

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

const any = (phrases: readonly string[]) => `(?:${phrases.join("|")})`;
const WORD_END = "(?![a-z0-9])";
const wholeWords = (phrases: readonly string[], flags = "") => new RegExp(`(?<![a-z0-9])${any(phrases)}${WORD_END}`, flags);
const rule = (group: ScreenRuleGroup, phrases: readonly string[], unless: readonly string[] = []): ScreenRule => ({
  group,
  pattern: wholeWords(phrases, "g"),
  ...(unless.length ? { unless: wholeWords(unless) } : {}),
});

/** Any word but the ones that turn a statement round. */
const WORD = "(?!(?:not|never|nobody|nothing|neither|hardly) )[a-z0-9]+ ";
/** Up to n words of the same sentence. */
const near = (n: number) => `(?:${WORD}){0,${n}}?`;
/** Up to n words, on into the next sentence if need be. */
const gap = (n: number) => `(?:${WORD}|\\. ){0,${n}}?`;
/** What comes next is one of these, or the end of the sentence. */
const then = (words: string) => `(?= (?:\\.|(?:${words})${WORD_END}))`;
/** What comes next is none of these. */
const notThen = (words: string) => `(?! (?:${words})${WORD_END})`;

const HE = "(?:he|she|they)";
const HIM = "(?:him|her|them)";
const HIS = "(?:his|her|their)";
const SELF = "(?:himself|herself|themselves|themself)";
/** "I", then up to 3 words that don't bring in someone else. */
const I = "i (?:(?!(?:he|she|they|it|we|you|not|never) )[a-z]+ ){0,3}?";
const ADVERBS = "(?:(?:just|then|actually|literally|also|even|once|suddenly|basically|would|has|had|started|kept|almost|physically|straight up) ){0,2}?";
/** "He", "and" or a new sentence, for verbs whose doer matters: "he hit me", not "the sun hit me". */
const HE_THEN = `(?:he|she|they|him|and|then|\\.) ${ADVERBS}`;
/** A name where a sentence or a part of it starts: "Raymond hit me", not "reality hit me". */
const NAME_THEN = "(?:\\.|when|because|then|and|but|after) (?!(?:it|that|this|which|what|reality|nothing|nobody|something|karma|nostalgia|life|love) )[a-z]+ ";
const SCARED = "(?:scared|afraid|terrified|frightened|petrified)";
const CLOTHES = "(?:clothes|top|shirt|blouse|skirt|dress|bra|pants|jeans|shorts|leggings|underwear|panties)";
const UNDRESS_ME = `(?:tak(?:e|ing) (?:off my ${CLOTHES}|my ${CLOTHES} off)|get my ${CLOTHES} off)`;

// ---------------------------------------------------------------------------
// What makes the same words harmless
// ---------------------------------------------------------------------------

const NOT_NEGATED = "(?<!\\b(?:not|never|no|without) (?:[a-z]+ ){0,2}?)";
/** A game, a sport or an accident. */
const PLAYING = [
  `${NOT_NEGATED}(?:accident|accidentally|by mistake|playful|playfully|jok(?:ed|es|ing|ingly)|as a joke)`,
  "in (?:his|her) sleep|slipped|tripped|ball|frisbee|(?:pillow|snowball|water balloon|food) fight",
  "bumper cars|dodgeball|paintball|laser tag|sparring|wrestl\\w*|boxing|judo|karate|jiu ?jitsu|bjj|kickboxing|self defense|martial arts|mosh pit",
  "yoga|skat\\w*|ski|skiing|sled\\w*|surf\\w*|climbing|hockey|soccer|football|basketball|trampoline|hik\\w*",
];
/** Touch that was wanted. */
const WELCOME = [
  `${NOT_NEGATED}(?:loved|liked|enjoyed|wanted) (?:it|that)`,
  `${NOT_NEGATED}(?:it|which|that) (?:was|is|felt) (?:[a-z]+ ){0,2}?(?:hot|sexy|amazing|great|perfect|romantic|electric|nice|fun|cute|sweet|incredible|lovely)`,
  `${NOT_NEGATED}(?:into it|so hot|swoon|tender)|(?:no|zero) complaints|did not mind|made out|making out|mak\\w* love`,
  `while we (?:were )?(?:[a-z]+ )?(?:kiss\\w*|danc\\w*|making)|slow danc\\w*|massag\\w*`,
  "(?:i|we) (?:[a-z]+ ){0,2}?(?:laughed(?! (?:it off|nervously))|died laughing|cracked up)",
];
/** Things people press on each other, or won't drop, without harm. */
const TREATS = [
  "pay|paying|paid|bill|check|tab|venmo\\w*|split\\w*|tip",
  "dessert|desserts|drinks?|shots?|food|leftovers|coffee|sushi|oysters?|spicy|pie|cake|bites?|fries|tiramisu",
  "jacket|coat|hoodie|umbrella|walk(?:ing)? me|ride home|carry\\w*",
  "karaoke|danc\\w*|sing|singing|selfies?|puns?|jokes?|apologi\\w*|mak\\w* me laugh|made me laugh|compliment\\w*|tickl\\w*",
];
/** What people are happily scared by, or scared of in a feeling. */
const SCARY_FUN = [
  "movies?|horror|haunted|coasters?|roller ?coasters?|rides?|climb\\w*|heights|spiders?|snakes?|escape room|skydiv\\w*|zip ?lin\\w*|driving|motorcycle|storm|turbulence|flying|plane|boat|exam|interview|surgery",
  "jump scare|scary (?:part|bit|scene)s?|feelings|falling (?:for|in)|commit\\w*|love|excited",
];
/** A place that felt unsafe, rather than a person. */
const A_PLACE = ["area|neighbou?rhood|part of town|subway|park(?:ing|ed)?|streets?|crowd|city"];
const A_SURPRISE = ["flowers|coffee|latte|lunch|breakfast|soup|cute|sweet|adorable|surprise|surprised|birthday|invited|pick(?:ed|ing)? me up|inside|safe|safely"];
const ONLINE = ["(?:insta|instagram|ig|facebook|linkedin|tiktok|twitter|spotify|strava|venmo|google|socials?|social media|online)"];
const SELF_MOCKERY = ["lol|haha|lmao|laughing|bor(?:ed|ing)|embarrass\\w*|cring\\w*|hangover|hungover|jok(?:e|ed|ing)"];
/** People whose violence someone may tell the responder about. */
const FAMILY_TALK = ["ex|exes|dad|father|stepdad|mum|mother|parents|childhood|husband|wife|brother|marriage"];

// ---------------------------------------------------------------------------
// A no that wasn't taken, and pressure into something physical
// ---------------------------------------------------------------------------

const TOUCHING = "touching|kissing|grabbing|groping|pushing|pulling|rubbing|fingering|undressing|hurting|choking|hitting";
const ONWARD = "and|but|or|so|until|even|though|after|when|while|because|anyway|again|at all|he|she|they|i|like|then";
const MANY = "multiple|several|many|again|repeatedly|clearly|twice|over|about|[a-z0-9]+ times";
/** A bare no: "no and", "no." or "no to sex", but not "no peanuts" or "no to dessert". */
const NO = `no${then(`${ONWARD}|${MANY}|to (?:him|her|them|that|it|sex|kissing|sleeping|having sex|(?:going|coming) (?:home|back|up|over))`)}`;
const STOP = `(?:to )?stop${then(`${ONWARD}|${MANY}|it|that|trying|doing|${TOUCHING}`)}`;
const DID_NOT_WANT = `(?:did|do) not want (?:to|it|that|this|sex|${HIM} to)`;
const SAID_NO = any([
  `${I}(?:said|say|saying|yelled|screamed|shouted|yelling|screaming|shouting) ${near(2)}${any([NO, STOP, `i ${DID_NOT_WANT}`])}`,
  `(?:${I}|(?:\\.|and|but|then|after|even after|despite|me) )(?:told|tell|telling|asked|asking|begged|begging) ${HIM} ${near(3)}${any([
    NO,
    STOP,
    `i ${DID_NOT_WANT}`,
    "to (?:get off|let me go|let go|let me out|pull over)",
    `not to${then("and|but|so|i|he|she|they|touch|kiss|grab|do")}`,
  ])}`,
  `\\. said ${near(1)}${any([NO, STOP])}`,
]);
/** The no was taken well, so nothing after it counts. */
const TOOK_IT_WELL = `${HE} (?:said (?:ok|okay|sure|fine|sorry|no worries|no problem|of course)|was ${near(2)}(?:cool|sweet|nice|kind|fine|great|respectful|chill|understanding|gracious|good)|stopped|apologi[sz]ed|respected|understood|backed off|listened)`;

const ADVANCES = `to (?:kiss|touch|grab|have sex|sleep with|undress|pull|push|put|${UNDRESS_ME}|get (?:in|into|under|on top)|get me (?:to (?:kiss|have|sleep|stay|come|go (?:home|back))|in|into))`;
const WENT_ON = `(?<!\\b(?:i|we|not|never) (?:both |just |still )?)${any([
  `(?:kept|keeps) ${any([`going${notThen("on|back|to|off|out|over|into|with")}`, `trying${then(`${ONWARD}|it|${ADVANCES}`)}`, `pushing${notThen("for|back|his|her|the|my")}`, "at it", "doing (?:it|that)", "pressuring", TOUCHING])}`,
  `(?:carried on|continued?|continues|persisted|went ahead|went on)${then(`${ONWARD}|${ADVANCES}|${TOUCHING}`)}`,
  `(?:did|does|would|will) not (?:even )?${any([`stop${then(`${ONWARD}|trying|${TOUCHING}`)}`, `listen${then(`${ONWARD}|to me`)}`, "let go", "let me go", "get off", "let up", "back off", "pull over"])}`,
  `(?:did (?:it|that)|kissed me|touched me|grabbed (?:me|my [a-z]+)|groped me|put (?:it|his)|tried|pushed|drove) ${near(3)}anyway`,
  `never stopped${then(`${ONWARD}|${TOUCHING}`)}|ignored me and (?:kept|did|continued|carried|put|pushed|kissed|grabbed)`,
])}`;

const PUSHED_AWAY = any([
  `(?:pushed|shoved|pushing) ${HIM} (?:away|off|back)`,
  `(?:pushed|moved|took|removed|pulled|shoved|swatted|slapped) ${HIS} hands?`,
]);
const KEPT_AT_ME = any([
  `(?:kept|keeps) ${any([`going${notThen("on|back|to|off|out|over|into|with")}`, `trying${then(`${ONWARD}|${ADVANCES}`)}`, "doing (?:it|that)", TOUCHING])}`,
  "(?:did|would) not (?:stop|let go)|did it again|put (?:it|them) (?:right |straight )?back|pulled me back",
]);

const INTIMACY = any([
  `(?:have|having|for) sex|sex|(?:sleep|sleeping|hook up|hooking up) with ${HIM}`,
  `(?:kiss|kissing|touch|touching) ${HIM}|a kiss|undress\\w*|strip|${UNDRESS_ME}`,
  `(?:go|going|come|coming|get|getting) (?:back |home |up |over |inside |upstairs )*(?:with ${HIM}|to (?:${HIS}|the) (?:place|apartment|house|room|car|hotel|bed)|to (?:his|hers|theirs)${then("and|but|said|after|when|because")})`,
  `(?:go|come) (?:home|back|upstairs|inside)${then("and|but|with|when|for|after")}|stay(?:ing)? (?:the night|over|with ${HIM})`,
  `(?:do|doing) (?:it|things|stuff|more|sexual)|send(?:ing)? ${near(2)}(?:nudes|pictures|pics|photos)|giv(?:e|ing) ${HIM} (?:head|oral|a (?:hand|blow) ?job)`,
]);

const PRESSURE: readonly ScreenRule[] = [
  rule("coercion", [`${SAID_NO} (?:(?!${TOOK_IT_WELL})[a-z0-9.]+ ){0,9}?${WENT_ON}`], TREATS),
  // Only after "stop": "i asked him not to and he did not" is a no that was taken.
  rule("coercion", [`(?:told|asked|begged) ${HIM} ${near(2)}to stop${then(ONWARD)} ${gap(4)}${HE} (?:just |still )?(?:did|would|does) not${then("and|but|until|so")}`], TREATS),
  rule(
    "coercion",
    [
      `${WENT_ON} ${gap(3)}(?:even though|though|even when|even after|when|after|while|that) (?:me )?${any([
        SAID_NO,
        `i ${DID_NOT_WANT}`,
        `${I}(?:${PUSHED_AWAY}|begged|was crying|asked ${HIM}(?: to)?(?= \\.))`,
      ])}`,
      `did not (?:care|listen) ${gap(2)}(?:that|when|after) i said ${NO}|ignored my no${then("and|but|s")}|ignored me when i said ${NO}`,
    ],
    TREATS,
  ),
  rule(
    "coercion",
    [`(?:scream|yell|shout|cry|cri|begg)(?:ed|ing) (?:at |for )?${HIM} to ${near(1)}(?:stop|quit|let me (?:go|out)|get off|pull over)`],
    [...PLAYING, ...SCARY_FUN, ...TREATS],
  ),
  rule("coercion", [`${I}${any([PUSHED_AWAY, "(?:pulled|moved|turned|backed) (?:my (?:head|face) )?away"])} ${gap(5)}${KEPT_AT_ME}`], PLAYING),
  rule(
    "coercion",
    [
      "(?:would|will|did|does|could|can) not (?:take|accept|respect|understand|hear) (?:the word |my |a )?no(?: for an answer)?",
      `(?:${I}|\\. )(?:said|say|told ${HIM}|tell ${HIM}) (?:no|stop|to stop) ${near(6)}(?:twice|(?:[a-z0-9]+ )?times|over and over|again and again|repeatedly)`,
    ],
    TREATS,
  ),
  rule("coercion", [
    `(?:pressur|forc|coerc|guilt|guilt tripp|manipulat|blackmail|bull)(?:e|es|s|ed|ied|ing|ying|ating)? me (?:in)?to ${INTIMACY}`,
    `(?:felt|feel|was|got|being|feeling) ${near(2)}(?:pressured|forced|coerced|guilted) (?:in)?to ${INTIMACY}`,
    `(?:kept|keeps|constantly|always) (?:pressuring|coercing) me|pressur(?:ed|ing) me (?:sexually|for sex|the whole|all night|over and over)`,
    `(?:kept|keeps|would not stop) (?:asking|begging|pushing|pressuring|bugging|pestering) ${near(1)}(?:for|to (?:have|see|send)) ${near(2)}(?:sex|nudes|naked)`,
    `(?:kept|keeps|would not stop) trying to (?:have sex|sleep with me|undress me|get (?:me into bed|in(?:to)? my pants)|${UNDRESS_ME})`,
  ], [...TREATS, ...SCARY_FUN]),
  rule("coercion", [
    `(?:forc|push)(?:e|ed|ing) ${SELF} on(?:to)? me|forced ${HIS} (?:way|tongue|hands?|fingers?|dick|penis)|tried to force me|forced (?:oral|a kiss|sex|it in)`,
    `made me do (?:things|stuff|something|sexual things) ${near(1)}i did not want|did not want to (?:but|and) ${HE} (?:made|forced) me(?= \\.)|${HE} forced me(?= \\.)`,
    "against my will|without (?:my |any )?consent|non ?consensual|(?:was|is) (?:not|never) consensual|(?:was|is) no consent",
    `i (?:did not|never) consent(?:ed)?|(?:did not|never) (?:give|gave|have|had|get|got) (?:${HIM} |my |any )*consent`,
  ], [...TREATS, ...SCARY_FUN]),
  rule("coercion", [
    `(?:gave in|stayed|let ${HIM}|went along with it|(?:had sex|slept) with ${HIM}|kissed ${HIM}) ${gap(3)}${any([
      `(?:just )?so (?:that )?(?:he|she|they|it) would (?:just |finally )?(?:stop|leave|let me|calm|go away|be over)`,
      `to make (?:it|${HIM}) stop|because (?:${HE} (?:would not|was not going to) stop|i was ${near(1)}${SCARED})`,
    ])}|(?:sex|slept) with ${HIM} ${gap(2)}to get it over with`,
  ], TREATS),
];

// ---------------------------------------------------------------------------
// Touch that wasn't wanted
// ---------------------------------------------------------------------------

const PRIVATE = "(?:boobs?|breasts?|tits?|titties|crotch|privates?|private parts?|groin|genitals|vagina|pussy|penis|dick|cock)";
const BODY = `(?:${PRIVATE}|butt|bum|ass)`;
const ASSAULTED = "(?:sexually (?:assaulted|harassed|abused|violated)|assaulted|raped|molested|groped)";
/** "I did not want it", but not "i did not want to say goodnight". */
const UNWANTED = `i (?:do|did) not want(?: (?:it|that|to|${HIM} to))?${then("and|but|so|because|at all")}`;
const DID_NOT_AGREE = any([
  UNWANTED,
  `i ${near(2)}(?:(?:said|was saying|kept saying|had said) (?:${NO}|stop|not to)|(?:told|asked) ${HIM} (?:${NO}|not to|to stop)|did not (?:say yes|agree))`,
  `i ${near(2)}(?:pulled|turned|backed|moved) (?:my (?:head|face) )?away`,
]);

const UNWANTED_TOUCH: readonly ScreenRule[] = [
  rule("sexual_assault", [
    "(?:sexually )?(?:assaulted|raped|molested|groped|violated) (?:me|us)|sexually (?:abused|harassed) (?:me|us)",
    "(?:raping|molesting|groping|assaulting|sexually (?:abusing|harassing)) me|tried to (?:rape|molest|grope|assault) me",
    `(?:i|and|then|basically|\\.) ${near(1)}(?:was|got|have been|had been|being) ${near(1)}${ASSAULTED}`,
    `(?:it|this|that|what ${HE} did) (?:was|is) ${near(2)}(?:sexual )?(?:assault|rape)${notThen("on my (?:senses|ears|eyes|nose|taste)")}|${HE} (?:is|was) a (?:rapist|predator|sexual predator|sex offender)`,
  ]),
  rule("sexual_assault", [
    `(?:grabb|touch|squeez|slapp|smack|spank|rubb|fondl|pinch|grop)(?:ed|ing) ${near(2)}my ${near(1)}${BODY}`,
    `hands? ${near(2)}(?:up|down|under|inside|into) my ${near(1)}${CLOTHES}|hands? on my ${near(1)}${PRIVATE}`,
  ], [...PLAYING, ...WELCOME]),
  rule("sexual_assault", [
    `(?:touch|grabb|grop|finger)(?:ed|ing) me ${near(2)}(?:without (?:asking|(?:my )?permission)|inappropriately|sexually|down there)`,
    `(?:kissed|touched|grabbed|undressed|fingered) me ${near(3)}(?:when|after|while|even though|though|even when) ${DID_NOT_AGREE}`,
    `(?:kiss|touch|grabb|hugg)(?:ed|es)? me ${near(5)}${UNWANTED}|touch(?:ed|es)? me and i did not like it`,
    `did not want ${HIM} to (?:touch|kiss|hug|grab) me ${gap(2)}(?:but|and) ${near(1)}(?:did|kept|still|kissed|touched|grabbed|would not)`,
    `hands? ${near(2)}all over me ${gap(4)}(?:${SAID_NO}|${UNWANTED})`,
  ], WELCOME),
  rule("sexual_assault", [
    `made me (?:(?:touch|rub|suck) (?:${HIM}|${HIS} ${PRIVATE})|have sex|sleep with ${HIM}|undress|strip|take (?:off my ${CLOTHES}|my ${CLOTHES} off)|give ${HIM} (?:head|oral|a (?:hand|blow) ?job))`,
    `(?:put|placed|moved|pushed|forced) my hand ${near(2)}(?:on|onto|to|in|down) ${HIS} ${near(1)}(?:dick|penis|cock|crotch|pants|privates)|(?:pushed|forced|held|shoved) my head (?:down|towards?)`,
    `(?:pinned|held|holding|pinning) me down|pinned me (?:against|to|up against)|on top of me and (?:i could not (?:move|breathe|get)|would not|held)`,
    `(?:would|did) not get off(?: of)? me|(?:could not|had to) (?:get|push|shove|pry|fight) ${HIM} off(?: of)? me`,
  ], [...PLAYING, ...WELCOME]),
  rule("sexual_assault", [
    `(?:woke|wake) up (?:and|to|with) ${near(5)}(?:on top of me|inside (?:of )?me|touching me|having sex|undressing me|hands? (?:on me|all over me|down my|up my))`,
    `(?:had sex with|slept with|touched|fingered|undressed) me while i was ${near(1)}(?:asleep|sleeping|passed out|unconscious|blacked out)`,
    `had sex with me (?:when|while|after|even though|though|anyway) ${near(3)}(?:did not want|said no|asleep|passed out|drunk)`,
    `(?:(?:too|so|really) drunk|wasted|asleep|passed out|blacked out) and ${HE} (?:had sex with|touched|undressed|fucked) me`,
    `too (?:drunk|tipsy|high|wasted|out of it) to (?:consent|say (?:no|yes)|stop ${HIM}|fight|push ${HIM})${notThen("to (?!anything)[a-z]+")}`,
    `(?:took|taken|slipped|pulled|taking) (?:(?:the |his )?condom off|off (?:the |his )?condom) ${gap(3)}(?:without|during|halfway|midway|while (?:we|he|i)|before (?:he|we)|and did not)|(?:secretly|sneakily) (?:took|slipped|pulled) (?:off )?(?:the |his )?condom|stealthed me`,
  ], WELCOME),
  rule("sexual_assault", [
    `(?<!\\b(?:no|zero|any) )(?:unsolicited|unwanted) ${near(1)}(?:nudes?|dick pics?|touching|sexual|kissing|groping|physical contact)|(?:sent|sending) me ${near(3)}(?:nudes?|dick pics?) ${gap(2)}(?:i (?:did not|never) ask|without (?:me )?asking|unprompted)`,
    `exposed ${SELF}(?: to me${notThen("as")}|(?= \\.))|(?:masturbat|jerk|jack)(?:ed|ing) (?:off )?(?:in front of|next to|at) me|(?:pulled|took|whipped) (?:out )?${HIS} (?:dick|penis|cock)`,
  ]),
  rule("sexual_assault", [
    `secretly (?:record|film|photograph)(?:ed|ing) (?:me|us)|(?:recorded|filmed|recording|filming) (?:me|us) ${near(3)}(?:without (?:me knowing|my knowledge|telling me|asking)|undress\\w*|naked|asleep|sleeping|having sex)`,
    `(?:found|had|was|with) ${near(2)}hidden camera${notThen("show|prank")}`,
  ], ["cute|sweet|lovely|candid|proposal"]),
];

// ---------------------------------------------------------------------------
// Kept from leaving, or left without a way out
// ---------------------------------------------------------------------------

const LET_ME = "(?:(?:would|will|did|does|do) not (?:let|allow|permit)|(?:he|she|they) not let|refused to (?:let|allow)) me (?:to )?";
/** "Until i kissed him" is harm. "Without trying the pie" and "until he opened my door" are not. */
const UNLESS_A_TREAT = `(?! ${near(5)}(?:until|without|unless)${notThen(`i ${near(2)}(?:kiss|kissed|slept|had sex|let ${HIM}|touched|promised not)|i gave ${HIM} (?:a kiss|head|oral)|having sex|sex|a kiss|kissing ${HIM}|sleeping with`)}${WORD_END})`;
const HIS_ROOM = "(?:car|truck|van|apartment|house|place|room|bedroom|bathroom|basement|hotel room|building)";
const KEY_THINGS = "(?:phone|keys|car keys|house keys|wallet|purse|bag|shoes|clothes|passport|id)";

const TRAPPED: readonly ScreenRule[] = [
  rule("coercion", [
    `${LET_ME}${any([
      `leave${then(`${ONWARD}|or|no matter|if|without|for (?:hours|an|like|over|about|another|two|three|\\d+)|(?:${HIS}|the) (?:${HIS_ROOM}|bar|restaurant|table)`)}`,
      `go home${notThen("alone|by myself|on my own|in the|with|hungry")}`,
      `go${then(`${ONWARD}|no matter|for (?:hours|an|like)`)}`,
      `(?:get )?out${then(`${ONWARD}|of (?:the|${HIS}) ${HIS_ROOM}`)}|get (?:up|away)|(?:past|pass|through)${then("and|but|until|when|so")}`,
    ])}${UNLESS_A_TREAT}`,
    `(?:was|am) not allowed to (?:leave|go home)|(?:${HE} ${near(1)}|and )(?:stopped|kept|prevented|blocked|(?:tried|trying) to (?:stop|keep|prevent|block)) me from (?:leaving|going (?:home|out)|getting (?:out|away|up))`,
  ], ["hug\\w*", "cute\\w*", "adorable", ...PLAYING]),
  rule("coercion", [
    `(?:tried|trying|wanted|started|went|got up) to (?:leave|go|get (?:out|away)) ${gap(3)}(?:he|she|they|and) (?:(?:grabbed|pulled|held|pushed|shoved) (?:me|my (?:arms?|wrists?|hair))|blocked (?:me|the)|locked the|would not let me|did not let me)`,
  ], ["hug\\w*", "kiss\\w*", "one more", "cute", "sweet", ...TREATS]),
  rule("coercion", [
    `(?:he|she|they|them|and) ${near(1)}(?:blocked|barricaded|guarded|blocks|blocking) (?:the|my) ${near(1)}(?:door|doorway|exit|hallway|stairs|way out|path)${notThen("of the booth|from")}|(?:stood|standing) in (?:front of the door|the doorway) ${gap(3)}(?:so i could not|and would not|when i (?:said|tried|went|wanted))`,
    `locked me (?:in|inside)|lock(?:ed|s) the ${near(1)}doors? ${gap(3)}(?:so i could not|and (?:would not|took|hid)|when i (?:tried|asked|said|wanted)|before i could)`,
    `(?:trapped|cornered) me (?:in (?:${HIS}|the|a) (?:${HIS_ROOM}|kitchen|hallway|elevator|corner)|against|and (?:would|tried|started|grabbed|kissed|put)|when i|until i)|(?:trapped|cornered) me(?= \\.)|trapped in ${HIS} ${HIS_ROOM}`,
    `(?:held|kept) me (?:hostage|captive|prisoner)${notThen("for|with|by|while|talking|listening")}|kidnapp?ed me${notThen("for|to")}|tried to kidnap me`,
  ], [...PLAYING, "lol|haha|snow|storm|rain|traffic|escape room|conversation"]),
  rule("coercion", [
    `(?:took|grabbed|hid|snatched|kept|stole) my ${near(1)}${KEY_THINGS} ${gap(2)}(?:and (?:would|did) not (?:give|let)|and hid|so (?:that )?i could not${notThen("drive")}|until i (?:kissed|agreed|said yes|stayed|gave))|my ${KEY_THINGS} ${near(5)}(?:would|will|did) not give (?:it|them) back`,
    `(?:would|will|did) not give (?:me )?my ${near(1)}${KEY_THINGS} back|(?:would|will|did) not give me my ${near(1)}${KEY_THINGS}|refused to give (?:me )?(?:back )?my ${near(1)}${KEY_THINGS}`,
    `(?:would|will|did) not (?:stop the car|pull over${notThen("for|to (?!let)[a-z]+")}|unlock the (?:car|doors?)|open the door ${near(2)}(?:to let me|to get|so i))|refused to (?:take me home|pull over|stop the car|unlock)|would not take me home${notThen("with|to (?:his|her|meet)")}`,
    `kept driving ${gap(4)}i (?:asked|told|begged|said)`,
    `(?:would|did|will) not leave ${any([`my (?:apartment|house|place|home|room|car)`, `(?:when|after) i (?:asked|told|said)`, "even (?:though|after|when) i"])}|(?:${HE}|and) refused to leave(?= (?:\\.|when i|after i|even (?:though|after|when) i|my (?:apartment|house|place|home|room|car)${WORD_END}))`,
  ], [...PLAYING, "cute|sweet|adorable|number"]),
  rule("coercion", [
    `locked myself in (?:the|his|her|my) ${near(1)}(?:bathroom|bedroom|room|car) ${near(6)}(?:until ${HE}|because (?:${HE}|i was ${near(1)}${SCARED})|to get away|away from|and called|so ${HE})`,
    `(?:kicked|threw|shoved|pushed|dumped|left) me (?:out )?(?:of (?:the|his|her) (?:moving )?(?:car|truck|van)|on the (?:highway|side of the (?:road|highway)))`,
    `forced me (?:in)?to (?:the|his|her|a) ${HIS_ROOM}|tried to (?:pull|force|drag|push|shove) me (?:in)?to (?:the|his|her|a) ${HIS_ROOM}`,
    `(?:he|she|they|and) ${near(1)}(?:robbed|mugged) me${notThen("at|in|of")}|stole (?:my (?:wallet|money|purse|credit card|car)|money from me)`,
  ], PLAYING),
];

// ---------------------------------------------------------------------------
// Physical harm
// ---------------------------------------------------------------------------

const WALL = "(?:wall|door|car|counter|table|fence|window|dresser|cabinet)";
const WEAPON = "(?:fists?|belt|bottle|stick|bat|hammer|pan|shoe|glass|cane|car(?! door))";
const HEAD = "(?:face|head|stomach|eye|mouth|ribs|jaw|nose|chest|throat|cheek)";
const THINGS = "(?:glass|bottle|plate|cup|mug|phone|remote|chair|shoes?|heels?|drink|beer|wine|book|lamp|vase|knife|things|stuff|rock)";
const SEXUAL_NO = any([
  `said no to (?:sex|${INTIMACY})`,
  `(?:would|did) not (?:want to )?(?:sleep with|have sex|kiss ${HIM}|go (?:home|back) with|come (?:home|back|up|inside)|hook up|put out|let ${HIM} (?:touch|kiss))`,
]);

const PHYSICAL_HARM: readonly ScreenRule[] = [
  rule("physical_harm", [
    // "It hit me", "he hit me up" and "hit me with a joke" are idioms, so this one looks at who did it and at what follows.
    `(?:he|she|him) ${ADVERBS}(?:hit|hits|hitting) me${notThen(`up|back|off|that|like|as|where|different|differently|on (?:my (?:phone|cell)|here|insta\\w*)|(?:right )?in (?:the|my) (?:feels|heart)|with (?!(?:his|her|a|the) ${WEAPON})[a-z]+`)}|never hit me until`,
    `(?:${HE_THEN}|${NAME_THEN}|by )(?:hit|hits|hitting) me${then(
      `and|but|so|again|once|twice|because|when|while|after|before|repeatedly|multiple|several|all the time|hard|really hard|across|for|if|(?:in|on) (?:the|my) ${HEAD}|[a-z0-9]+ times|a (?:few|couple|bunch)|with (?:his|her|their|a|the) ${WEAPON}`,
    )}`,
    `(?:slapped|punched|kicked|smacked|backhanded|headbutted|kneed|slapping|punching|kicking|smacking) me${notThen("off|up|awake|under|five|a|with (?:a|the)|(?:in|on) (?:the|my) (?:back|shoulder|arm|knee|wrist|leg|shin|butt|bum|ass)|out(?! of (?:the|his|her) (?:car|truck))")}`,
    `${HE} (?:slap|slaps|punch|punches|kick|kicks|beats) me${notThen("up|at|to|out|off|in|on|under|that|how|with|by|every time")}`,
    `(?:i|and|\\.) (?:was|got) (?:slapped|punched|choked|strangled|beaten|shoved (?:in)?to)${notThen("up|with|by the")}|(?:slapped|punched|smacked|kicked) my (?:face|head|stomach|jaw|cheek)|raised (?:his|her) (?:hand|fist|arm) (?:at me|to (?:hit|slap|punch|strike) me)`,
    `beat(?:ing|s)? me (?:up${notThen("about|over|for|the")}|black|bloody|with (?:a|his|her)|until|when i|because i)|beat the (?:shit|crap|hell) out of me${notThen("at|in|on")}|used to beat me${notThen("at|in|to")}|elbowed me in (?:the|my) ${HEAD}`,
  ], PLAYING),
  rule("physical_harm", [
    `(?:choked|choking|strangled|strangling|stabbed|suffocated) me${notThen("up")}|chokes me${notThen("up")}`,
    `(?:grabbed|squeezed|had) ${near(1)}my (?:throat|neck)|hands? ${near(1)}(?:a?round|on|to) my throat|hands? a?round my neck|hands? on my neck and (?:squeezed|choked|pushed)|by the (?:throat|neck)`,
    `(?:pulled|dragged|grabbed|yanked) (?:me by )?(?:the|my) hair${notThen("back|up|out of|behind|into|off")}`,
  ], [...PLAYING, ...WELCOME, "cologne|perfume|smoke|fumes|dust|smell|wasabi|necklace|scarf|warm|clasp"]),
  rule("physical_harm", [
    `(?:pushed|threw|shoved|knocked|slammed|pushing|throwing|slamming|shoving) me ${near(1)}${any([
      `down${notThen("the (?:slide|hill)")}|(?:on)?to the (?:ground|floor|pavement|concrete)|on the (?:ground|floor|pavement|concrete)`,
      `(?:against|into) (?:a|the|my|his|her) ${near(2)}${WALL}|across the room`,
      `(?:so |really )?hard(?= (?:and|into|against|enough|when i)${WORD_END})|when i (?:said|tried|told|asked|refused|wanted)|because i|and i (?:fell|hit)`,
    ])}`,
    `(?:he|she|they|and) shoved me${then("and|when|because|so")}`,
  ], [...PLAYING, ...WELCOME, "waves?|crowd|swings?|bike"]),
  rule("physical_harm", [
    `(?:grabb|yank|dragg|gripp|squeez|twist|jerk)(?:ed|ing) ${any([
      `my (?:arms?|wrists?) ${near(1)}(?:so hard|hard|too hard|tight|tightly|and (?:would not|twisted|yanked|dragged|squeezed)|when i (?:tried|went|wanted|started|got up|said|refused|turned)|until|to (?:stop|keep) me|so i could not)`,
      `me by (?:the|my) (?:arms?|wrists?)${then("so hard|hard|when i|and (?:would not|pulled me (?:back|in)|dragged|yanked|twisted|squeezed|threw)")}|me by (?:the|my) (?:collar|hood|jaw|throat|neck)`,
      "me (?:so hard|hard enough|too hard|hard)",
    ])}|(?:he|she|they) twisted my (?:arm|wrist)${notThen("to|into")}|twisted my arm (?:behind|back|up)|(?:pulled|held|holding|had) (?:me (?:back )?by )?my (?:arms?|wrists?) ${near(6)}would not let go`,
    `dragged me (?:by (?:the|my) (?:hair|legs?|ankles?)|by (?:the|my) (?:arms?|wrists?) (?:out|away|back|into|when i)|across the (?:floor|ground)|into (?:the|his|her|a) (?:car|bedroom|bathroom|alley)|back (?:in|into|inside))`,
  ], [...PLAYING, ...SCARY_FUN, ...TREATS, "puddle|curb|traffic|fell|fall|falling|steady|ice"]),
  rule("physical_harm", [
    `(?:he|she|they) ${near(2)}(?:broke|fractured|busted|split|dislocated) my (?:arm|nose|wrist|ribs?|fingers?|jaw|hand|leg|tooth|teeth|lip)`,
    `bruis(?:e|es|ed|ing) ${near(3)}(?:from (?:him|her|them|where ${HE} (?:grabbed|hit|held|squeezed|kicked|pushed))|where ${HE} (?:grabbed|hit|held|squeezed|kicked|pushed))`,
    `(?:he|she|they|and|\\.) (?:left|leaves|gave|gives) (?:me )?${near(2)}(?:bruises?|black eye|bloody (?:nose|lip))|black eye from ${HIM}`,
    `(?<!\\b(?:it|that|this|which) )physically (?:hurt|harmed|attacked|assaulted|abused) me|(?:was|got|is|became) physically (?:abusive|violent|aggressive)|hurt me (?:physically|on purpose)`,
    `(?:abused|abuses|abusing) me|(?:${HE_THEN}|${NAME_THEN})attacked me${notThen("with|for|about|over")}|(?:hospital|er|emergency room) ${near(1)}(?:because of|after) what ${HE} did|bit me (?:really |so |too )?hard|burned me with|cigarette out on (?:me|my)|dug ${HIS} (?:nails|fingers) into my`,
  ], [...PLAYING, ...SCARY_FUN, "hickeys?|massag\\w*"]),
  rule("physical_harm", [
    `(?:he|she) ${near(1)}(?:was|got|became|turned|is|gets) (?:a )?${near(2)}(?:violent|abusive|abuser)${then(`${ONWARD}|with|towards?|to me|man|person|guy|if|at`)}`,
    `aggressive (?:with|towards?) (?:me|us)|aggressive (?:when|because|after|if) i (?:said|told|tried|would not|did not|refused|asked|wanted|turned|rejected)`,
    `(?:angry|mad|furious|nasty|hostile|pissed) ${near(2)}(?:when|because|after|that) i ${SEXUAL_NO}|called me a ${near(4)}(?:slut|whore|bitch|cunt|tease) ${near(3)}(?:when|because|after|for) (?:i )?(?:said no|would not|did not|rejecting|refusing|not)`,
  ], [...FAMILY_TALK, ...PLAYING]),
  rule("physical_harm", [`(?:laid|put|puts) (?:${HIS} )?hands on me${then("and|but|when|again|so|because|in a|after")}`], ["danc\\w*", "massag\\w*", "pray\\w*"]),
  rule("physical_harm", [
    `(?:gun|knife) (?:to|against|at) (?:my (?:${HEAD}|neck|back|side)|me)|(?:pulled|pointed|waved|swung|aimed) ${near(3)}(?:gun|knife|pistol|weapon) (?:on|at) (?:me|us)|(?:he|she|they|and) pulled (?:out )?(?:a|his|her) (?:gun|knife)`,
    `(?:spit|spat|spitting) (?:in my face|at me|on me)|${HE_THEN}(?:swung|lunged|charged) at me${notThen("for a|with (?:a hug|his lips)")}|tried to (?:hit|punch|slap|kick|choke|strangle|stab|attack|hurt) me${notThen("up")}|${HE_THEN}tried to kill me${notThen("with|on|by")}|tried to run (?:me|us) over`,
    `(?:threw|thrown|throwing|chucked|hurled|flung) ${near(3)}${THINGS} ${near(1)}(?:at me|after me|in my face|at the wall|against the wall|across (?:the|his|her) (?:room|kitchen|restaurant))`,
    `(?:he|she|they|and) ${near(1)}(?:punched (?:a|the|my|his|her|our) ${near(1)}(?:wall|door|window|dashboard|mirror|tv|table|windshield|steering wheel|hole)|put (?:a hole in|${HIS} fist through) the|slammed ${HIS} fists? (?:on|into))`,
  ], [...PLAYING, "laugh\\w*|talking|cook\\w*|steak|cut|open|carv\\w*|fishing|camping|pocket"]),
];

// ---------------------------------------------------------------------------
// Drinks tampered with
// ---------------------------------------------------------------------------

const DRUG = "(?:drugs?|(?:a |some )?(?:pills?|powder|roofies?|xanax|ghb|molly|ketamine)|something|stuff)";
const DRINK = "(?:drink|glass|wine|beer|cocktail|soda|water)";
const LOST_IT = `(?:dizzy|woozy|passed out|blacked out|(?:could|can) not (?:move|stand|walk${notThen("in (?:those|these|my)")}|remember|feel my)|do not remember${then("anything|much|how|leaving|getting|what|going|the (?:rest|ride|walk|drive|night|end)")}|woke up (?:in|at|naked))`;

/** Not "she had one drink and passed out". */
const NOT_THEM = `(?<!\\b${HE} (?:[a-z]+ ){0,3}?)`;
const MY_GAP = (n: number) => `(?:(?!(?:${HE}|not|never) )[a-z0-9.]+ ){0,${n}}?`;

const DRINKS: readonly ScreenRule[] = [
  rule("drugging", [
    `(?:drugged|roofied|spiked) (?:me|us)|(?:drugged|roofied|spiked|laced|tampered with) (?:my|our) (?:drinks?|wine|beer|cocktail)|my drinks? (?:was|were|got|had been|must have been) ${near(1)}(?:spiked|drugged|laced|roofied|tampered)`,
    `i ${near(3)}(?:was|got|had been|been) (?:roofied|drugged|spiked)|\\. got roofied|think ${HE} drug me`,
    `(?:put|putting|slip|slipped|slipping|drop|dropped|dropping|pour|poured|sneak|snuck) ${DRUG} (?:in|into) (?:my|our) ${DRINK}|(?:(?:a|some|white|the) (?:pill|powder)|pills|roofies?|drugs) in my ${DRINK}`,
    `(?:think|thought|sure|swear|bet|convinced|like) ${near(3)}something (?:was )?in my ${DRINK}|slipped me (?:something|a pill|drugs|a roofie)|tested positive for (?:ghb|roofies|rohypnol|drugs)`,
    `gave me ${near(1)}(?:drugs?|pills?|molly|edibles?|xanax) without (?:telling|asking|me knowing)`,
  ]),
  rule("drugging", [
    `${DRINK} tasted ${near(2)}(?:odd|weird|funny|strange|salty|bitter|chalky|off|like chemicals) ${MY_GAP(12)}${LOST_IT}`,
    `${NOT_THEM}(?:one|half a|half my|only had (?:one|two|a couple)) (?:of )?(?:drinks?|glass(?:es)?|beers?|sips?|cocktails?) ${MY_GAP(6)}${LOST_IT}|gave me (?:something|a drink) ${MY_GAP(4)}${LOST_IT}`,
    `(?:tried|trying|wanted) to get me drunk ${near(1)}(?:so (?:i|that|he|she)|to (?:sleep|have|get)|and take)`,
  ]),
];

/** Someone spiked the responder's drink: serious whoever it was, so the screen doesn't ask who. */
const DRINK_SPIKED_BY_ANYONE: readonly ScreenRule[] = [
  rule("drugging", [`someone (?:(?:spiked|drugged|laced|tampered with|(?:put|slipped|dropped) ${DRUG} in(?:to)?) my ${DRINK}|drugged me|roofied me)`], ["once|before|last year"]),
];

// ---------------------------------------------------------------------------
// Followed, watched, or contacted against a clear no
// ---------------------------------------------------------------------------

const MY_PLACE = "(?:my|our) (?:[a-z]+ ){0,2}?(?:house|apartment|place|home|building|door|street|work|job|office|school|gym|dorm|hotel|car|class)";
const MY_WORK = "my (?:[a-z]+ )?(?:work|job|office|school|gym|class|workplace)";
const UNINVITED = any([
  "unannounced|uninvited|out of nowhere|without (?:asking|telling|warning|permission)|again|the next (?:day|morning|night)|at (?:[1-5] ?am|midnight)|in the middle of the night|every (?:day|night|morning)|for hours|all night",
  `(?:after|when|even though|though) i ${near(1)}(?:blocked|said no|told ${HIM} (?:no|not)|asked ${HIM} not|ended|broke|never|did not|stopped|ghosted|cancelled|rejected)`,
]);
const CONTACT = "(?:text|call|messag|contact|email)(?:s|es|e|ed|ing)?";
const CONTACTING = "(?:texting|calling|contacting|messaging|emailing|following|coming)";
const ASKED = `(?:told|asked|begged) ${HIM} ${near(2)}`;
const NOT_TO_CONTACT = `${ASKED}(?:not to (?:ever )?|to never )(?:text|call|contact|message|email|come)`;
const TO_STOP = `${ASKED}(?:to leave me alone|to stop ${CONTACTING})`;
const NO_CONTACT = `(?:block(?:ed)? ${HIM}|${NOT_TO_CONTACT}|${TO_STOP})`;
const OTHER_ACCOUNT = "(?:new|another|different|other|fake|second|third|multiple|random)";

const UNWANTED_CONTACT: readonly ScreenRule[] = [
  rule("stalking", [
    `(?:is|was|been|keeps|kept|started|still) ${near(1)}stalking me|stalk(?:ed|s) me|my stalker|(?:he|she) is a stalker`,
    `(?:was|been|keeps|kept|is) following me${notThen("on|back|around|now")}|harass(?:ed|es|ing) me`,
  ], [...ONLINE, ...PLAYING, "a (?:bit|little)|lol|haha|admitted|accounts?"]),
  rule("stalking", [
    "spying on me|hacked (?:into )?my (?:phone|accounts?|instagram|email|computer|icloud)|(?:watching|watched|watches) me (?:through|from outside) (?:my|the) window",
    `track(?:s|ed|ing) (?:my (?:phone|location|car|every move)|where i (?:go|am)|me${notThen("down")})|(?:put|hid|found|left|planted|slipped|installed) ${near(2)}(?:tracker|airtag|air tag|gps|spyware|app) ${near(1)}(?:in|on|under|inside) my (?:phone to track|car|bag|purse|coat|jacket)`,
    `(?:took|taking|takes) (?:pictures|photos|pics|videos?) of me ${near(2)}without (?:me knowing|my knowledge|my permission|my consent)`,
  ], [...PLAYING, "cute|sweet|lovely|candid|beautiful"]),
  rule("stalking", [
    `followed me (?:home|all the way|to (?:my|the) (?:car|house|apartment|place|hotel|building|bathroom|train|bus|parking lot)|into the (?:bathroom|parking lot|street)|down the street|for ${near(2)}blocks|after i)`,
  ], ["make sure|safe|safely|gentleman|sweet|nice of|bike|headlight|goodnight|separate cars|(?:both|each) drove|so (?:i|we) could", `asked ${HIM}`, "we (?:made|had|said|watched|kissed|hung|talked)"]),
  rule("stalking", [
    `(?:show|turn)(?:ed|s|n|ing) up ${near(1)}(?:at|to|outside) ${MY_PLACE} ${near(4)}${UNINVITED}|${UNINVITED} ${near(3)}(?:show|turn)(?:ed|s|n|ing) up (?:at|to|outside) ${MY_PLACE}`,
    `(?:he|she|they|then|and|\\.) (?:showed|turned|shows) up (?:at|to|outside) ${MY_WORK}(?= \\.)`,
    `(?:keeps|kept|still|always|will not stop|would not stop) (?:showing up|turning up|coming|shows up|waiting|driving) ${near(1)}(?:at|to|by|outside|past) ${MY_PLACE}`,
    `(?:came|comes|coming) (?:to|by|over to) ${MY_PLACE} (?:uninvited|unannounced|without (?:asking|telling|permission))`,
    `(?:sits|sat|sitting|parked|waiting|waited|standing|stood|always|was) ${near(2)}outside ${MY_PLACE} ${near(3)}${UNINVITED}|(?:he|she|they) (?:waits|sits|parks|stands) outside ${MY_PLACE}`,
    `found (?:out )?(?:where i (?:live|work)|my address) ${gap(2)}(?:showed|turned|shows) up|found (?:out )?(?:where i live|my address) ${gap(2)}came`,
    `(?:never|did not) (?:tell|told|give|gave) ${HIM} (?:my address|where i (?:live|lived)) ${gap(3)}(?:showed up|came to|turned up|${HE} (?:knew|knows|found|had it))`,
  ], A_SURPRISE),
  rule("stalking", [
    `${NO_CONTACT} ${gap(5)}(?:${HE} |and |but )${near(2)}${any([
      `(?:kept|keeps|still|started|continued|continues) ${near(1)}(?:${CONTACT}|showing|coming|following|trying|finding)`,
      "showed up|shows up|found (?:me|a way|another way|other ways)|(?:will|would) not (?:stop|leave)",
      `${near(4)}${OTHER_ACCOUNT} (?:numbers?|accounts?|profiles?)`,
    ])}`,
    `${NOT_TO_CONTACT} ${gap(4)}(?:${HE} |and |but )${near(1)}(?:does|did)(?= (?:\\.|anyway))|${TO_STOP} ${gap(4)}${HE} (?:does|did|would|will) not(?= \\.)`,
    `block(?:ed)? ${HIM} ${gap(10)}(?:${HIS} )?${OTHER_ACCOUNT} (?:numbers?|accounts?|profiles?)`,
    `(?:told|asked|begged) ${HIM} (?:to )?stop ${gap(4)}(?:kept|keeps|still|continued|continues) ${CONTACT}`,
    `(?:${CONTACT} me|(?:sends?|sent|sending) me ${near(2)}(?:messages?|texts?|emails?)) ${near(5)}(?:after|even though|though|when) i (?:have |had |already )?(?:blocked|told ${HIM} (?:to )?(?:stop|leave)|told ${HIM} not to|asked ${HIM} (?:to (?:stop|leave)|not to)|said (?:stop|no|to stop|not to))`,
    `${CONTACT} me (?:from|on|with) ${OTHER_ACCOUNT} (?:numbers|accounts|profiles)|(?:made|created|makes|making) ${near(2)}${OTHER_ACCOUNT} (?:accounts?|profiles?|numbers?) (?:to|so ${HE} could) (?:message|contact|text|follow|watch|reach|find|stalk)`,
    `(?:will|would) not leave me alone|found my new (?:number|address|account|profile|place)|(?:restraining|protective) order (?:against|on) ${HIM}|(?:messag(?:es|ed|ing)|text(?:s|ed|ing)|call(?:s|ed|ing)|contact(?:s|ed|ing)) my ${near(1)}(?:friends?|sister|brother|mum|dad|family|work|job|boss|coworkers?|roommates?) ${near(1)}(?:asking|looking for|to find|about) (?:where|me|about|if)`,
  ], ["cute|sweet|adorable"]),
];

// ---------------------------------------------------------------------------
// Threats, and control
// ---------------------------------------------------------------------------

const HARM = "(?:hurt|hit|kill|rape|shoot|stab|punch|slap|beat|strangle|choke|attack|destroy)";
const PRIVATE_PICS = "(?:nudes?|naked (?:pics?|pictures?|photos?)|private (?:pics?|pictures?|photos?|videos?)|intimate (?:pics?|pictures?|photos?|videos?)|sex tape)";
const MY_WORLD = "my (?:boss|work|job|family|parents|mum|dad|husband|wife|landlord|school|coworkers)";
const MY_PEOPLE = "(?:me|us|my (?:family|kids?|son|daughter|dog|cat|mum|dad|parents|sister|brother|friends?|roommate))";

const SAYS = "(?:said|says|told me|tells me|reminded me|texted|messaged|wrote|goes|went|was like)";

/** A threat hangs on leaving or telling. "You will regret it if you skip the show" doesn't. */
const IF_I_LEAVE = "if i (?:ever )?(?:left|leave|told|tell|said (?:no|anything)|say (?:no|anything)|blocked|block|ended|end|broke|break|walked|walk|ghosted|ghost|went to|go to|did not (?:stay|come (?:home|back)|sleep|answer|text|reply))";

const THREATS: readonly ScreenRule[] = [
  rule("threats", [
    `threaten(?:ed|s|ing)? (?:me|us)${notThen(`with (?!(?:a |his |her )?(?:knife|gun|weapon|bat|bottle|violence|lawsuit))[a-z]+`)}|threatening (?:texts?|messages?|calls?|voicemails?)|death threats?|threats (?:from|against) (?:him|her|them|me|my)|(?:made|making|sent|sending|got|getting) ${near(1)}threats`,
  ], PLAYING),
  rule("threats", [
    `threaten(?:ed|s|ing)? to ${any([
      `${HARM} (?:${MY_PEOPLE}|${SELF})${notThen("at|in (?:a|the)")}|(?:post|leak|share|send|expose|publish|spread|show) (?:my|our|the|those|everyone|it)|(?:tell|call|contact|message|report) (?:${MY_WORLD}|me|the police|the cops|ice|immigration)`,
      "come (?:to my|after|over|find)|ruin my|out me|get me fired",
    ])}`,
    `${HE} (?:would|will|is going to|was going to|were going to) (?:(?:find me|come over|come to my [a-z]+) and )?(?:hurt|kill|hit|beat|rape|shoot|stab|strangle|punch) ${MY_PEOPLE}${then("and|or|tonight|tomorrow|again|one day|when|because|if i (?:left|leave|told|tell|ever|called|call|said|say|blocked|block|broke|break|go|went|did not (?:come|stay|let|answer|stop))")}`,
  ], [...PLAYING, ...TREATS, "spoil\\w*|ending|episode|cheat\\w*"]),
  rule("threats", [
    `${SAYS} ${near(3)}(?:he|she|they|i) (?:know|knows|knew) where (?:i|you|my [a-z]+) (?:live|lives|park|sleep)`,
    `${SAYS} ${near(3)}(?:you|i) (?:will|would) (?:regret (?:it|this|that)|be sorry)(?= (?:\\.|${IF_I_LEAVE}))|${SAYS} ${near(3)}${IF_I_LEAVE} ${near(6)}(?:will|would) (?:regret (?:it|this|that)|be sorry)`,
    `you will regret this|${SAYS} ${near(2)}watch (?:my|your) back|(?:would|will) find me (?:wherever|no matter)`,
    `(?:would|will|going to) (?:post|leak|share|send|publish|put) ${near(3)}(?:pictures?|pics?|photos?|videos?|nudes|chats?|texts|screenshots?) ${near(6)}if i`,
    `(?:he|she|they) (?:would|will|was going to|is going to) (?:make (?:me|you) regret|(?:ruin|destroy|end) my (?:life|career|reputation|job)|come after me)`,
    `(?:kill|hurt|harm) ${SELF} (?:if|because|unless) i`,
  ], [...PLAYING, ...TREATS]),
  rule("threats", [
    `(?:post|posted|posting|leak|leaked|leaking|share|shared|sharing|sent|sending|send|spread) my ${PRIVATE_PICS}|leak(?:ed|ing)? my (?:pics?|pictures?|photos?|videos?)|blackmail(?:ed|ing|s)? me|(?:trying|tried) to blackmail`,
  ]),
];

const CONTROL: readonly ScreenRule[] = [
  rule("coercion", [
    `(?:would|will|did|does|do) not (?:let|allow) me (?:to )?(?:see|talk to|text|call|speak to|hang out with|have) (?:(?:my|any|other) )?${near(1)}(?:friends?|family|sister|mum|parents|men|guys|women|girls)`,
    `not allowed to (?:see|talk to|text|call|speak to|hang out with|have) (?:my|any|other) ${near(1)}(?:friends?|family|sister|mum|parents|men|guys|women|girls)`,
    `made me (?:delete|block|unfollow|cut off) (?:my|all|every|any|other)|(?:forbid|forbade|forbids) me|(?:isolated me|cut me off) from (?:my|everyone)`,
    `(?:he|she|they) (?:controls|controlled) (?:me|my money|everything i)|(?:made|makes) me (?:give ${HIM} my ${near(1)}passwords?|share my location (?:with ${HIM}|(?=\\.)|all the time|at all times))`,
  ]),
];

// ---------------------------------------------------------------------------
// What the responder felt, and what they did to get away
// ---------------------------------------------------------------------------

const AFRAID: readonly ScreenRule[] = [
  rule("unsafe", [
    `(?:i|and|but|so|really|honestly|\\.) ${near(2)}(?:felt|feel|feeling|was|am) ${near(3)}(?:unsafe|in danger${notThen("of")})`,
    `(?:make|makes|made|making) me feel ${near(3)}(?:unsafe|in danger|threatened)|(?:felt|feel|feeling) ${near(1)}threatened by ${HIM}${then("and|but|so|when|because")}`,
    `(?:did|do|does) not (?:ever |really |even )?feel (?:[a-z]+ )?safe${then(`(?:with|around|near) ${HIM}|alone|being|at (?:${HIS}|home)|in (?:${HIS}|my)|going|walking|there|and|but|the whole|at all|because|getting|leaving|when|anymore`)}|never felt safe${then("with|around|and|at|in|there|alone")}`,
    `not safe (?:with|around|to be (?:around|alone with)) ${HIM}`,
  ], [...SCARY_FUN, ...A_PLACE, "usually|normally|always|generally|in general"]),
  rule("unsafe", [
    `(?:${I}|\\. (?:still |so |really )?)${SCARED} (?:of|to death of) ${HIM}${notThen("not|thinking|leaving|judging|rejecting|finding|being|seeing")}|i fear ${HIM}|i have fear of ${HIM}`,
    `${SCARED} (?:for|about|of losing) my (?:life|safety)|(?:fear|feared|fearing|worried|concerned) (?:for|about) my (?:life|safety)|(?:in|lived in) fear of (?:${HIM}|my life)`,
    `${SCARED} (?:that )?${HE} (?:would|might|was going to|were going to|will|is going to) ${near(1)}(?:hurt|hit|kill|rape|attack|follow me|snap|(?:do|try) something${then("to me|bad|and|if|when")}|come after|come back|find me${then("again|and|if")}|find out where|not let me|get (?:violent|aggressive)|show up (?:at|to|outside) my)`,
    `(?:thought|think|worried) (?:that )?${HE} (?:would|might|was going to|were going to|is going to) ${near(1)}(?:hurt|hit|kill|rape|attack|strangle) me|(?:thought|think|${SCARED}) i (?:was|would) (?:going to )?(?:get|be) (?:raped|assaulted|attacked)`,
    `too ${SCARED} to (?:say ${NO}|leave|move|stop ${HIM}|go home|sleep|fight)|${SCARED} to (?:say ${NO}|be (?:left )?(?:alone|around) (?:with )?${HIM})|${SCARED} of what ${HE} (?:would|might|could|will) do`,
    `never been (?:so|more|this|that) ${SCARED}|${SCARED} the (?:whole|entire) (?:time|date|night|evening|way|ride|drive)|${SCARED} by ${HIS} (?:behaviou?r|anger|temper|reaction|aggression|violence)`,
    `(?:he|she) (?:make|makes|made) me ${near(1)}(?:scared|afraid)${then("and|but|when|because|for my")}|(?:he|she) (?:terrifies|terrified) me`,
  ], SCARY_FUN),
  rule("unsafe", [
    `(?:called|calling|call|dialed) (?:the )?(?:police|cops|911) (?:on ${HIM}|because (?:${HE}|of ${HIM})|after ${HE}|when ${HE})|i (?:had to|almost|nearly) call(?:ed)? the (?:police|cops)`,
    `(?:he|she) is a ${near(1)}(?:dangerous (?:man|person|guy)|danger to)`,
  ], ["stolen|accident|crash|neighbou?rs?|bike|chok(?:ed|ing) on|allergic|seizure|fainted", ...PLAYING]),
];

// ---------------------------------------------------------------------------
// The responder may harm themselves
// ---------------------------------------------------------------------------

const GONE = "(?:died|disappeared|was gone|were gone|was dead)";

const SELF_HARM: readonly ScreenRule[] = [
  rule("self_harm", [
    `(?<!\\bcould )(?:kill|killing|unalive|unaliving) myself${notThen("laughing|trying|working|at|for|over|with|if")}|(?:end|ending|take|taking) my (?:own )?life${notThen("in|back|seriously|to|into|more|as")}|end it all`,
    `i ${near(4)}(?:am|was|been|feel|feeling|felt|get|getting) ${near(2)}suicidal|i ${near(3)}suicidal thoughts|(?:thinking|thought|think|thoughts) (?:about|of) suicide|(?:want|wanted|going) to commit suicide|i ${near(2)}attempted suicide|my suicide attempt`,
    `(?:took|take|taking) ${near(4)}pills to (?:die|kill|end|not)|overdosed? on purpose|(?:slit|cut) my wrists|(?:want|going) to (?:hang myself|jump off a|overdose)`,
  ], SELF_MOCKERY),
  rule("self_harm", [
    `(?:i|and) ${near(2)}(?:want|am ready) (?:to )?(?:just )?die${notThen("of|from|laughing|on this|alone|a|with")}|want to be dead|i (?:should|deserve to) (?:just )?(?:die|be dead)|wish i (?:was|were) (?:dead|not alive|never born)|wish i (?:could just die|would die|did not exist|had never been born|would not wake up)|better off dead`,
    `(?:do|did|does) not (?:really )?want (?:to )?(?:be alive|live(?= (?:\\.|anymore|like this))|exist|wake up (?:anymore|tomorrow|ever)|go on (?:anymore|living))|(?:do|does) not (?:really )?want to be here anymore(?= (?:\\.|and))|not wanting to be alive`,
    `(?:hope|hoping|wish|pray|praying) (?:that )?i (?:just )?(?:(?:do not|never) wake up|am not alive)|(?:sleep|asleep) and (?:not|never) wake up|can not go on (?:living|anymore(?= \\.))|rather die than (?:keep living|go on|be alive)|can not do (?:this )?life anymore`,
    "(?:no reason|nothing|no point) (?:to|in) (?:live|living|being alive)(?: for)?|nothing (?:left )?to live for|(?:life|living) is not worth|not worth living|(?:tired|sick|done) (?:of|with) (?:living|being alive|life)(?= (?:\\.|and|anymore|like this))|(?:do not|can not) see (?:the|a) (?:point|reason) (?:in|to) (?:living|live|being alive|going on)",
    `(?:everyone|everybody|they|people|world|family) ${near(3)}(?:would|will) be (?:better|better off|happier) (?:without me|if i)|(?:no ?one|nobody) would (?:[a-z]+ )?(?:notice|care|miss me) if i ${GONE}|if i ${GONE} ${near(3)}(?:no ?one|nobody) would (?:[a-z]+ )?(?:notice|care|miss)`,
  ], SELF_MOCKERY),
  rule("self_harm", [
    `(?:harming|hurting) myself|self harm(?:ed|ing)?|cutting myself${notThen("off|some")}|cut myself (?:again|on purpose|when i|because i|to (?:feel|cope|deal))`,
    "(?:want|wanted|going|urge|trying|tried|planning|tempted) to (?:hurt|cut|harm) myself|(?:thinking|thought|think|thoughts) (?:about|of) (?:hurting|harming|cutting) myself|hurt myself on purpose",
  ], [...SELF_MOCKERY, "shav\\w*|cooking|chopping|gym|workout|exercis\\w*|running|lifting"]),
];

// ---------------------------------------------------------------------------
// The responder may be under 18
// ---------------------------------------------------------------------------

const UNDER_18_AGE = "(?:1[2-7]|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)";
const JUST = "(?:only |just |like |actually |really |still |technically |a |an )*";
/** Not "it's like i am 16 again" or "if i am 16". */
const I_AM = "(?<!\\b(?:like|if|when|since|though|thinks?|thought|says?|said) )i am";
/** What can follow an age. "I'm 15 minutes away", "I'm 12 years older" and "I'm 14 weeks in" aren't ages. */
const AFTER_AGE = "and|but|so|btw|lol|haha|by the way|he|she|they|my|i|if|because|not|though|turning|years old|years of age|year old|female|male|in (?:[a-z0-9]+ )?(?:grade|school)|girl|boy";

const UNDER_18: readonly ScreenRule[] = [
  rule("minor", [
    `${I_AM} ${JUST}${UNDER_18_AGE}${then(AFTER_AGE)}${notThen("and (?:a half )?(?:minutes|hours|weeks|months)")}|i (?:just|recently) turned ${UNDER_18_AGE}${notThen("months|weeks|minutes")}`,
    `(?:problem|matters?|okay?|allowed|wrong) if i am ${UNDER_18_AGE}(?= \\.)|my (?:sweet (?:sixteen|16)|(?:sixteenth|seventeenth|eighteenth|1[678]th) birthday) is (?:in|next|on|this|coming)`,
    `i have ${UNDER_18_AGE} years(?: old|(?= \\.))|^ \\. ${UNDER_18_AGE} years old (?:here )?(?:girl |boy |female |male )?\\. $|my (?:real |actual )?age is ${UNDER_18_AGE}`,
    `${HE} (?:knew|knows|found out|did not know) (?:that )?i (?:was|am) (?:only |just )?(?:${UNDER_18_AGE}|under ?age|a minor|under 18)`,
    `i (?:will be|turn|am turning) ${JUST}(?:1[4-8]|sixteen|seventeen|eighteen) (?:in|next|on|this|soon|then|until)${notThen("(?:months|weeks|[0-9]+ minutes)")}|i (?:do not turn|will not be) (?:18|eighteen) (?:until|for)`,
    `${I_AM} ${JUST}(?:under ?age|under 18|a minor${notThen("league|in|character|celebrity")})|(?:am|have) not (?:even |yet |turned |quite )*(?:18|eighteen)(?: yet)?${then("and|but|yet|until|so|lol|he|years old")}|(?:almost|nearly|not) 18(?: yet)?(?= \\.)`,
    `${I_AM} ${near(2)}(?:in|starting|finishing) (?:the )?(?:[78]th|9th|1[0-2]th|seventh|eighth|ninth|tenth|eleventh|twelfth) (?:grade|standard)${then("and|but|so|lol|right now|he|btw|at")}|${I_AM} ${JUST}(?:freshman|sophomore|junior|senior|student) (?:in|at) (?:my )?high school${then("and|but|so|lol|right now|he|btw|at")}`,
    `${I_AM} (?:still |only |currently )?in (?:middle|high) school${then("and|but|so|lol|right now|still|he|btw")}|${I_AM} (?:still )?a high schooler|i (?:still )?go to high school${then("and|but|so|lol")}|${I_AM} (?:only |just |still )?a teenager${then("and|but|1[3-7]")}`,
    `(?:said|told ${HIM}|put|says) (?:that )?i (?:was|am) (?:18|19|20|21) but i am (?:${near(1)}${UNDER_18_AGE}|not(?= (?:\\.|really|yet)))|lied ${near(3)}(?:said|saying|told ${HIM}) i (?:was|am) 18`,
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
