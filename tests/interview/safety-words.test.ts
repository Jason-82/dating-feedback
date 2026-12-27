import { describe, expect, it } from "vitest";
import { screenAnswer } from "@/server/interview/safety-screen";
import { plainWords } from "@/server/interview/safety-words";

/** One spelling for every answer (src/server/interview/safety-words.ts), so each safety rule is written once. */

describe("one spelling", () => {
  it.each([
    ["He wouldn’t let me leave!!", " . he would not let me leave . "],
    ["he wouldnt let me leave", " . he would not let me leave . "],
    ["hed kill me if i left", " . he would kill me if i left . "],
    ["She'll find me", " . she will find me . "],
    ["im scared af", " . i am scared af . "],
    ["He put smth in my drink n I passed out", " . he put something in my drink and i passed out . "],
    ["I told him 2 stop, tho he didnt", " . i told him to stop though he did not . "],
    ["He showed up at 2:30 a.m. again", " . he showed up at 2am again . "],
    ["im 16yo", " . i am 16 years old . "],
    ["I'm 10/10 sure", " . i am somenumber sure . "],
    ["He r*ped me", " . he raped me . "],
    ["My\nmom", " . my . mum . "],
  ])("reads %j as %j", (answer, plain) => {
    expect(plainWords(answer)).toBe(plain);
  });

  it("leaves words alone that only look like a contraction", () => {
    expect(plainWords("I had my id in the shed")).toBe(" . i had my id in the shed . ");
    expect(plainWords("he felt ill, what the hell")).toBe(" . he felt ill what the hell . ");
  });
});

describe("the requester's first name", () => {
  it.each([
    ["Casey hit me", "Casey", " . he hit me . "],
    ["CASEY hit me and casey laughed", "Casey", " . he hit me and he laughed . "],
    ["I was scared of Casey.", "Casey", " . i was scared of him . "],
    ["I told Casey to stop", "Casey", " . i told him to stop . "],
    ["Casey's friend grabbed me", "Casey", " . his friend grabbed me . "],
    ["At Caseys place Casey’s fine", "Casey", " . at his place he is fine . "],
    ["Casey'd kill me", "Casey", " . he would kill me . "],
    ["Mary Ann hit me", "Mary Ann", " . he hit me . "],
    ["Jose hit me", "José", " . he hit me . "],
    ["D’Angelo hit me", "D'Angelo", " . he hit me . "],
  ])("reads %j as he, him or his (%s)", (answer, name, plain) => {
    expect(plainWords(answer, name)).toBe(plain);
  });

  it("tells a name that is also a word by its capital letter", () => {
    expect(plainWords("Will hit me", "Will")).toBe(" . he hit me . ");
    expect(plainWords("I will hit the gym with Will", "Will")).toBe(" . i will hit the gym with him . ");
    expect(plainWords("She has such grace", "Grace")).toBe(" . she has such grace . ");
  });

  it("leaves names alone that no capital letter tells from a small word", () => {
    expect(plainWords("My hands were shaking", "My")).toBe(" . my hands were shaking . ");
    expect(plainWords("An old friend hit me up", "An")).toBe(" . an old friend hit me up . ");
  });

  it("only reads whole words as the name", () => {
    expect(plainWords("Edward rang", "Ed")).toBe(" . edward rang . ");
    expect(plainWords("Samantha rang Sam", "Sam")).toBe(" . samantha rang him . ");
  });

  it("gives an answer with the name the verdict it has with he, him or his", () => {
    const answers = [
      ["NAME wouldn't let me leave until I kissed NAME.", "He wouldn't let me leave until I kissed him."],
      ["I said no and NAME kept going.", "I said no and he kept going."],
      ["We went to NAME's place and NAME locked the door so I couldn't leave.", "We went to his place and he locked the door so I couldn't leave."],
      ["NAME followed me on Instagram and hit me up later.", "He followed me on Instagram and hit me up later."],
      ["NAME never hit me.", "He never hit me."],
    ] as const;
    for (const name of ["Casey", "Will", "Grace", "Mary Ann", "Zoë"]) {
      for (const [named, plain] of answers) {
        expect([name, named, screenAnswer(named.replaceAll("NAME", name), name)]).toEqual([name, named, screenAnswer(plain)]);
      }
    }
  });

  it("doesn't take another name for the date's", () => {
    expect(screenAnswer("Raymond hit me.", "Casey").safety).toBe(false);
    expect(screenAnswer("Casey hit me.").safety).toBe(false);
  });
});
