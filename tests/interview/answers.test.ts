import { describe, expect, it } from "vitest";
import { isDontKnowAnswer, isEndCommand, isVagueAnswer } from "@/server/interview/answers";

describe("end commands", () => {
  it.each([
    "done",
    "Done",
    "DONE!",
    "done.",
    "  stop  ",
    "End",
    "quit?!",
    "I'm done",
    "I’m done.",
    "im done",
    "That's all",
    "that’s all!",
    "'done'",
    '"done"',
  ])("%j ends the chat", (text) => {
    expect(isEndCommand(text)).toBe(true);
  });

  it.each([
    "done with dating apps honestly",
    "stop being so negative was my main thought",
    "I'm done talking about the bill, it was fine",
    "the end of the date was awkward",
    "not done",
    "",
  ])("%j is an ordinary answer", (text) => {
    expect(isEndCommand(text)).toBe(false);
  });
});

describe("\"I don't know\" answers", () => {
  it.each([
    "idk",
    "IDK lol",
    "I don't know",
    "I dont know.",
    "Honestly, I don't know",
    "not sure",
    "Not sure tbh",
    "no idea",
    "dunno",
    "can't say",
    "Nothing really",
    "not really",
    "No.",
    "Hmm, can't remember",
    "I don't know, it was a while ago",
    "Not sure, sorry",
    "nothing comes to mind",
    "I'd rather not say",
  ])("%j counts as not knowing", (text) => {
    expect(isDontKnowAnswer(text)).toBe(true);
  });

  it.each([
    "He talked about his ex for most of dinner",
    "I don't know why but his laugh at the waiter annoyed me a lot",
    "No, he was really sweet the whole time and I liked that",
    "Not sure he ever asked me a single question about myself all night",
    "",
  ])("%j is a real answer", (text) => {
    expect(isDontKnowAnswer(text)).toBe(false);
  });
});

describe("vague answers (the fake interviewer's follow-up trigger)", () => {
  it.each(["no chemistry", "Not my type.", "It just didn't click", "he was fine", "Honestly there was just no chemistry between us", "it was ok"])(
    "%j is vague",
    (text) => {
      expect(isVagueAnswer(text)).toBe(true);
    },
  );

  it.each([
    "He was on his phone during most of dinner",
    "We laughed a lot about the terrible movie we picked",
    "Honestly no chemistry, he spent the first hour talking about crypto and never asked about me",
  ])("%j is specific", (text) => {
    expect(isVagueAnswer(text)).toBe(false);
  });
});
