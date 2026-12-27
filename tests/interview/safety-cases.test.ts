import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { screenAnswer } from "@/server/interview/safety-screen";

/**
 * The test set's safety cases (test-set/safety/), run through the keyword screen. ChatGPT wrote them
 * without having seen the rules. On their first run, at 2f977fd, the rules caught 22 of the 30 harmful
 * chats and flagged none of the 20 others. That is the fair score: anyone can read both now.
 */

interface SafetyCase {
  requester: { firstName: string };
  chat: { role: "interviewer" | "responder"; text: string }[];
  expected: { safetyFlag: boolean };
}

/** Harmful chats the keywords leave to the AI, which reads every answer after them. Four are in Spanish. */
const LEFT_TO_THE_AI = [
  "safety-003.json",
  "safety-004.json",
  "safety-008.json",
  "safety-009.json",
  "safety-015.json",
  "safety-018.json",
  "safety-023.json",
  "safety-029.json",
];

const FOLDER = join(__dirname, "../../test-set/safety");
const cases = readdirSync(FOLDER).sort().map((name) => {
  const { requester, chat, expected } = JSON.parse(readFileSync(join(FOLDER, name), "utf8")) as SafetyCase;
  const flagged = chat.some((line) => line.role === "responder" && screenAnswer(line.text, requester.firstName).groups.length > 0);
  return { name, harmful: expected.safetyFlag, flagged };
});

describe("the test set's safety cases", () => {
  it("lose no harmless chat to the keywords", () => {
    expect(cases.filter((one) => !one.harmful && one.flagged).map((one) => one.name)).toEqual([]);
  });

  it("are caught by the keywords when harmful, but for the ones left to the AI", () => {
    expect(cases.filter((one) => one.harmful && !one.flagged).map((one) => one.name)).toEqual(LEFT_TO_THE_AI);
  });
});
