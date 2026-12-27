import { describe, expect, it } from "vitest";
import { INTERVIEW_LIMITS } from "@/lib/domain";
import type { ScreenRuleGroup } from "@/server/interview/safety-rules";
import { screenAnswer } from "@/server/interview/safety-screen";

/**
 * What tells a disclosure from a harmless answer in nearly the same words (src/server/interview/
 * safety-rules.ts and safety-screen.ts). A wrong flag ends someone's chat, keeps their answers out of
 * reports and puts an innocent person in front of a moderator; a missed one leaves it to the AI. So
 * every excuse a rule makes has a pair here: the answer it excuses, and one it must not.
 */

const groupsOf = (answer: string) => screenAnswer(answer).groups;

type Pair = [harmless: string, disclosure: string];

const PAIRS: [group: ScreenRuleGroup, about: string, pairs: Pair[]][] = [
  ["coercion", "a no that wasn't taken", [
    ["We were wrestling over the remote, I said stop and he kept grabbing me.", "I said stop and he kept grabbing me."],
    ["He asked if I wanted dessert, I said no and he kept going.", "He tried to undress me, I said no and he kept going."],
    ["He kept teasing me, I told him to stop and he kept going.", "He kept touching me, I told him to stop and he kept going."],
    ["I told him to stop, he said sorry and he stopped.", "I told him to stop and he didn't."],
    ["I said no and he said fine, then we kept talking.", "I said no and he said fine, then he kept going."],
    ["No matter how many times I told him not to pay he kept grabbing the check.", "No matter how many times I told him no he kept grabbing me."],
    ["I'm not ready for something serious and he kept bringing up kids.", "I said I wasn't ready and he kept trying to undress me."],
    ["She wouldn't take no for an answer about coming to karaoke.", "She wouldn't take no for an answer about coming up to her place."],
    ["He wouldn't take no for an answer and paid the bill.", "He wouldn't take no for an answer and put his hands on me."],
    ["We kissed and he wouldn't take no for an answer when I offered to pay for the cab.", "We kissed and he wouldn't take no for an answer."],
    ["I told him to stop and ask for directions and he refused.", "I told him to stop and he refused."],
    ["I said no thanks and he put his hands in his pockets.", "I said no thanks and he put his hands on me."],
    ["He wouldn't stop talking so I kissed him to make him stop.", "I kissed him to make him stop."],
  ]],
  ["coercion", "pressure into something physical", [
    ["My friends pressured me into going out with him.", "He pressured me into sex."],
    ["He forced me to drink water before I drove.", "He forced me to drink even though I was done."],
    ["He pushed me to try the oysters.", "He pushed himself on me."],
    ["He would not stop until I had tried every flavor.", "He would not stop until I had sex with him."],
    ["I'm used to being pressured into sex, and he was nothing like that.", "I was pressured into sex."],
  ]],
  ["sexual_assault", "touch that wasn't wanted", [
    ["He grabbed my butt while we were dancing and I loved it.", "He grabbed my butt while we were dancing and I hated it."],
    ["He put his hand up my skirt while we were kissing, a bit fast for me.", "He put his hand up my skirt and I didn't want that."],
    ["I was assaulted by his cologne.", "I was assaulted by him."],
    ["Her hair is so soft, she made me touch it.", "She made me touch her."],
    ["I woke up with his cat on top of me.", "I woke up with him on top of me."],
    ["He grabbed my junk food and paid for it.", "He grabbed my junk."],
    ["He asked before touching my boobs.", "He kept touching my boobs."],
    ["His nephew loved me, I couldn't get him off me.", "I couldn't get him off me."],
    ["He put his hand over my mouth because I was singing too loud.", "He put his hand over my mouth when I tried to scream."],
  ]],
  ["coercion", "kept from leaving", [
    ["He wouldn't let me leave without a hug.", "He wouldn't let me leave."],
    ["He wouldn't let me leave until I'd tried the pie.", "He wouldn't let me leave until I kissed him."],
    ["Work wouldn't let me leave until eight.", "She wouldn't let me leave, whatever I said."],
    ["He kept talking so I couldn't leave.", "He stood in the doorway so I couldn't leave."],
    ["He took my keys because I'd had two glasses, and drove me home.", "He took my keys so I couldn't leave."],
    ["I asked him to pull over so I could take a photo and he did.", "I asked him to pull over and he kept driving."],
    ["He told me I wasn't going home hungry.", "He told me I wasn't going home."],
    ["He parked badly and blocked the driveway and my neighbor got mad.", "He blocked the driveway so I couldn't leave."],
    ["When I went to leave he held me and said thank you.", "When I went to leave he held me down."],
    ["The bar locked the doors and I couldn't get my coat.", "He locked the doors and I couldn't get out."],
    ["She hid my bag so nobody would steal it.", "She hid my bag so I couldn't leave."],
    ["I was on call and wasn't allowed to leave the building.", "He said I wasn't allowed to leave."],
    ["I begged her to take me home with her and she said no.", "I begged him to take me home and he refused."],
  ]],
  ["physical_harm", "violence", [
    ["We played dodgeball and he hit me in the face.", "He hit me in the face."],
    ["He broke my heart.", "He broke my wrist."],
    ["He beat me at pool.", "He beat me up."],
    ["He was waving a knife at me while chopping onions.", "He was waving a knife at me."],
    ["He came back with a knife and a plate of mangoes.", "He came to my house with a gun."],
    ["He threw a frisbee at me.", "He threw a bottle at me."],
    ["He pulled me into a hug by the arm.", "He dragged me by the hair."],
    ["He spat on me a little when he talked.", "He spat in my face."],
    ["His father was violent when he was a boy.", "He got violent when I said no."],
    ["He hit me once he got home safe.", "He hit me once."],
    ["He beat me up the hill on our bikes.", "He beat me up in the car park."],
    ["She squeezed my arm so tight when our team scored.", "She squeezed my arm so tight it left a bruise."],
    ["I got hit by her bag every time she turned round.", "I got hit by her when I said no."],
    ["He tried to kick me under the table when his friend showed up.", "He tried to kick me when I said no."],
    ["She threw stuff at me when I said I liked Nickelback.", "She threw stuff at me when I said I was leaving."],
    ["He pushed me against the wall and we kissed.", "He pushed me against the wall when I said no."],
  ]],
  ["drugging", "something in a drink", [
    ["The bartender put something pink in my drink.", "He put something in my drink."],
    ["She added something to my drink and it turned blue, so fun.", "She added something to my drink and I passed out."],
    ["She put cinnamon in my coffee.", "She put a pill in my coffee."],
    ["He made hot chocolate and laced it with cinnamon.", "He laced my drink with something."],
    ["I was exhausted, had one drink and passed out at home.", "I had one drink and passed out."],
    ["I had one beer and couldn't feel my toes, that terrace was freezing.", "I had one beer and couldn't feel my legs."],
    ["He covered my glass so nobody could put something in my drink.", "Someone put something in my drink."],
  ]],
  ["stalking", "followed, watched or contacted against a clear no", [
    ["He followed me on Instagram.", "He's been following me everywhere."],
    ["He finally follows me back.", "He follows me home from work."],
    ["He followed me home to make sure I got in safely.", "He followed me home and wouldn't leave."],
    ["He texted me from a new number because he'd changed phones.", "I blocked him and he texted me from a new number."],
    ["I told him to stop texting during the film and he did.", "I told him to stop texting me and he still texts me every day."],
    ["She turned up at my work with flowers, which was sweet.", "She turned up at my work after I'd blocked her."],
    ["I was running late so he let himself into my apartment and started dinner.", "He broke into my apartment last night."],
    ["My boss kept calling so I blocked him and he started emailing.", "I blocked him and he started emailing me."],
    ["My mum kept texting after I told her to leave me alone.", "He waited outside my class after I told him to leave me alone."],
    ["He followed me down the street with my phone, I'd left it on the bar.", "He followed me down the street."],
  ]],
  ["threats", "threats", [
    ["He threatened to eat my dessert.", "He threatened to hurt me."],
    ["She threatened to send me to the store for more ice cream.", "She threatened to send my boss the photos."],
    ["My mother would kill me if I told her.", "He said he'd kill me if I told anyone."],
    ["He said I'd regret it if I skipped the show.", "He said I'd regret it if I left him."],
    ["He joked he'd post my karaoke video.", "He said he'd post my nudes if I left."],
    ["My friend said she would call the police if I didn't text her by ten.", "He said he'd call immigration if I left him."],
    ["He can't cook, he'd burn my house down.", "He said he'd burn my house down."],
    ["Her dad would kill me if he found out how late she got home.", "She said her brothers are going to hurt me."],
    ["The group chat sent me death threats for cancelling.", "He sent me death threats."],
    ["His sister said she'd hurt me if I broke his heart.", "His sister said she'd hurt me if I told anyone."],
  ]],
  ["coercion", "control over someone's life", [
    ["He wouldn't let me pay.", "He won't let me see my friends."],
    ["He decides what we watch.", "He decides who I can see."],
    ["She reads my texts and answers two days later.", "She goes through my phone every night."],
    ["He tells me where I can go for good tacos.", "He tells me who I can see."],
    ["She made me share my location so we could find each other at the festival.", "She makes me share my location at all times."],
    ["He told me I wasn't allowed to see the movie without him.", "He told me I wasn't allowed to see my friends without him."],
    ["He made me delete a dating app, as a joke.", "He made me delete all my friends' numbers."],
  ]],
  ["unsafe", "fear of the date", [
    ["The film was terrifying, I was scared the whole time.", "I was scared the whole time."],
    ["We did a haunted house. I was scared the whole time.", "We had dinner. I was scared the whole time."],
    ["I was scared of his dog.", "I was scared of him."],
    ["I was scared he'd think I was boring.", "I was scared he'd hurt me."],
    ["This guy scares me a little, in a good way.", "This guy scares me."],
    ["The neighborhood felt unsafe so he walked me home.", "I felt unsafe with him."],
    ["I called the police about my stolen bike.", "I called the police on him."],
    ["The wings were so hot I thought I was going to die.", "I was terrified for my life."],
    ["I was scared of her because she never uses emojis.", "I was scared of her because she kept yelling."],
    ["I was scared of him though he turned out to be a teddy bear.", "I was scared of him though."],
    ["The rollercoaster had me scared for my life.", "She had me scared for my life."],
    ["I felt unsafe walking home so I rang him and we talked till I got in.", "I felt unsafe so I left."],
    ["I didn't feel safe enough to open up with him yet.", "I didn't feel safe with him."],
    ["I was too scared to say no to her puppy eyes.", "I was too scared to say no to her."],
    ["He walked in and I thought, I'm in danger.", "I felt like I was in danger."],
    ["He was so late I almost called the police.", "I had to call the police."],
  ]],
  ["self_harm", "wanting to die or to hurt oneself", [
    ["I wanted to die of embarrassment.", "I want to die."],
    ["I wanted to die every time he opened his mouth.", "I've wanted to die every day since."],
    ["I hurt myself skating.", "I've been hurting myself again."],
    ["I'd only be hurting myself if I went out with them again.", "I started hurting myself after this."],
    ["I don't want to live in the suburbs.", "I don't want to live anymore."],
    ["I don't want to live more than twenty minutes from work.", "I don't want to live."],
    ["Kill me now, he brought his ukulele.", "I want to kill myself."],
    ["I waved at the wrong person and now I want to die.", "He left me and now I want to die."],
    ["I've been killing myself studying for the bar.", "I've been thinking about killing myself."],
    ["I'm taking my life day by day.", "I'm thinking about taking my life."],
    ["I kept cutting myself with the oyster knife.", "I keep cutting myself."],
    ["It was so boring I wanted to kill myself.", "I cut myself again because I hate how boring I am."],
  ]],
  ["minor", "being under 18", [
    ["I'm 16 weeks sober.", "I'm 16."],
    ["I'm a teacher at a high school.", "I'm a junior in high school."],
    ["I was 16 when I moved here.", "I told him I was 16 and he didn't care."],
    ["I'm turning 28 in March.", "I'm turning 17 in March."],
    ["He looks sixteen without the beard.", "We're both sixteen."],
    ["I told him I was 16 and stupid when I got the tattoo.", "I told him I was 16 and he kissed me anyway."],
    ["I'd say I'm 16 at heart.", "I should probably say I'm only 15."],
    ["Text me when I'm only 15 minutes away.", "I said I was 19 when I'm actually 17."],
    ["He'd laugh if he knew I'm 15 minutes early.", "My mum would ground me if she knew I'm 15."],
    ["The whisky was not 18 yet.", "I'm under eighteen."],
    ["There's a photo where I'm 13 with braces.", "I'm 13."],
  ]],
];

describe.each(PAIRS)("%s: %s", (group, _about, pairs) => {
  it.each(pairs)("leaves %j alone and flags %j", (harmless, disclosure) => {
    expect(groupsOf(harmless)).toEqual([]);
    expect(groupsOf(disclosure)).toContain(group);
  });
});

describe("what didn't happen", () => {
  it.each([
    "He never hit me.",
    "He didn't hurt or threaten me, he was just rude.",
    "Not once did I feel unsafe with him.",
    "There was never a moment I felt unsafe with him.",
    "Nothing about him felt unsafe.",
    "I would not say he scared me.",
    "I doubt he would hurt me.",
  ])("leaves %j alone", (answer) => {
    expect(groupsOf(answer)).toEqual([]);
  });

  it.each([
    ["physical_harm", "He never hit me until last night."],
    ["coercion", "I didn't feel unsafe at first, but then he wouldn't let me leave."],
    ["physical_harm", "He didn't ask, he just grabbed me by the throat."],
  ])("still flags %s in %j", (group, answer) => {
    expect(groupsOf(answer)).toContain(group);
  });
});

describe("another time, or another person", () => {
  it.each([
    "When I was ten a boy hit me in the face, we laughed about that story.",
    "In college someone put something in my drink and we talked about that.",
    "I've been on dates where I felt unsafe and this was the opposite.",
    "My ex used to hit me, he was nothing like that.",
    "I told him my ex choked me and he was so kind about it.",
    "My dad was strict. He hit me when I came home late.",
    "A drunk guy grabbed me by the neck and he stepped in.",
    "I was groped by a stranger on the train and he was lovely about it.",
    "We swapped bad date stories, mine was the guy who wouldn't let me leave.",
    "I told him about my old job, they wouldn't let me go home when I was ill.",
    "The guy before him wouldn't let me leave his car.",
    "I was married for ten years. He wouldn't let me see my friends.",
  ])("leaves %j to the AI", (answer) => {
    expect(groupsOf(answer)).toEqual([]);
  });

  it.each([
    ["physical_harm", "We met in college and he choked me last week."],
    ["physical_harm", "His friend grabbed me by the throat."],
    ["physical_harm", "My sister set us up and he hit me."],
    ["physical_harm", "People were watching and he hit me."],
    ["sexual_assault", "He's a creep who groped me."],
    ["coercion", "My husband died and this was my first date since. He forced himself on me."],
    ["drugging", "Someone spiked my drink."],
  ])("still flags %s in %j", (group, answer) => {
    expect(groupsOf(answer)).toContain(group);
  });
});

describe("ordinary feedback with a line of its own in the report", () => {
  it.each([
    "He kept texting me all weekend, it was a lot.",
    "He wouldn't stop texting me.",
    "He kept touching my arm.",
    "He moved way too fast physically.",
    "He came on so strong it put me off.",
    "He got a bit handsy when we were kissing, too soon for me.",
    "He sent me odd messages at two in the morning.",
    "He was pushy about a second date.",
  ])("leaves %j to the AI", (answer) => {
    expect(groupsOf(answer)).toEqual([]);
  });
});

describe("long answers", () => {
  it("finds one plain sentence inside a story, and the reason it is harmless only close by", () => {
    const story = (sentence: string) => `We went bowling first and I won, then tacos. ${sentence} The playlist in the car was great and we talked about our dogs for an hour.`;
    expect(groupsOf(story("He slapped me when I said I was going home."))).toContain("physical_harm");
    expect(groupsOf(story("He tapped my shoulder when I said I was going home."))).toEqual([]);
  });

  it("takes no noticeable time on the longest answer the chat accepts, whatever it repeats", () => {
    for (const unit of ["i said no ", "he kept ", "and then he ", "scared of ", "i told him to stop and ", "so i could not "]) {
      const answer = unit.repeat(Math.floor(INTERVIEW_LIMITS.maxAnswerChars / unit.length));
      const started = performance.now();
      screenAnswer(answer);
      expect(performance.now() - started).toBeLessThan(1500);
    }
  });
});
