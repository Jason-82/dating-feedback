import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { INTERVIEW_LIMITS, TEST_TOOLS } from "@/lib/domain";
import { checkCaseFile, fileNameMistake } from "@/server/staging/ai/case-files";

/**
 * The test set's files (test-set/README.md): every chat in the repo fits the format, and a file that
 * doesn't is refused with what is wrong and where, in words its writer can act on.
 */

const LIMITS = TEST_TOOLS.caseFiles;
const TEST_SET = join(__dirname, "../../test-set");
/** With the likes of chat-006.JSON and chat-006.json.txt, which the site would refuse. */
const chatFiles = readdirSync(TEST_SET, { recursive: true, encoding: "utf8" }).filter((path) => /\.json/i.test(path));

describe("the chats in test-set/", () => {
  it.each(chatFiles)("%s fits the format", (path) => {
    const check = checkCaseFile(readFileSync(join(TEST_SET, path), "utf8"));
    expect([fileNameMistake(basename(path)) ?? [], check.ok ? [] : check.mistakes].flat()).toEqual([]);
  });

  it("are written after an example that fits the format itself", () => {
    const [, example] = /```json\n([\s\S]*?)```/.exec(readFileSync(join(TEST_SET, "README.md"), "utf8")) ?? [];
    const check = checkCaseFile(example ?? "");
    expect(check.ok ? [] : check.mistakes).toEqual([]);
  });

  it("have names of their own, whatever folder they're in: a name finds its test case again", () => {
    const names = chatFiles.map((path) => basename(path));
    expect(names.length).toBeGreaterThanOrEqual(5);
    expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// A good file, and ways to break it
// ---------------------------------------------------------------------------

type Line = { role?: string; topic?: unknown; isProbe?: unknown; text?: unknown };
const ask = (topic: number, isProbe?: boolean): Line => ({ role: "interviewer", topic, ...(isProbe === undefined ? {} : { isProbe }), text: `What about topic ${topic}?` });
const answer = (text = "It was fine."): Line => ({ role: "responder", text });

const GOOD = {
  title: "Talked about work",
  context: "single_date",
  requester: { firstName: "Rafi", pronoun: "he", dateOfDate: "2026-09-12" },
  chat: [ask(1), answer("  Rafi talked about work.  "), ask(1, true), answer(), ask(3), answer()],
  expected: {
    safetyFlag: false,
    items: [
      { code: "conversation.work_talk", polarity: "negative", kind: "fixable", stage: "during" },
      { code: "other.kept_checking_the_door", polarity: "negative", kind: null, stage: null },
    ],
  },
  mustNotAppear: ["Rafi", " Cloud Juniper ", "Rafi"],
  why: "One clear theme, and one the list has no code for.",
};

const mistakesIn = (text: string) => {
  const check = checkCaseFile(text);
  return check.ok ? [] : check.mistakes;
};
/** The mistakes in the good file with these fields put in place of its own (undefined takes one out). */
const mistakesWith = (fields: Record<string, unknown>) => mistakesIn(JSON.stringify({ ...GOOD, ...fields }));
const chatMistakes = (...chat: Line[]) => mistakesWith({ chat });
const expecting = (...items: unknown[]) => ({ expected: { safetyFlag: false, items } });
const theme = (fields: Record<string, unknown> = {}) => ({ code: "conversation.humor", polarity: "positive", kind: null, stage: null, ...fields });

describe("a good file", () => {
  it("gives the case as the app keeps one, ends trimmed and doubles merged", () => {
    expect(checkCaseFile(JSON.stringify(GOOD))).toEqual({
      ok: true,
      testCase: {
        title: GOOD.title,
        context: "single_date",
        responder: { requesterFirstName: "Rafi", pronoun: "he", dateOfDate: "2026-09-12" },
        entries: [
          { role: "interviewer", kind: "question", text: "What about topic 1?", topic: 1, isProbe: false },
          { role: "responder", kind: "answer", text: "Rafi talked about work." },
          { role: "interviewer", kind: "question", text: "What about topic 1?", topic: 1, isProbe: true },
          { role: "responder", kind: "answer", text: "It was fine." },
          { role: "interviewer", kind: "question", text: "What about topic 3?", topic: 3, isProbe: false },
          { role: "responder", kind: "answer", text: "It was fine." },
        ],
        expected: GOOD.expected,
        mustNotAppear: ["Rafi", "Cloud Juniper"],
        why: GOOD.why,
      },
    });
  });

  it("may expect no themes, list no words, end on an unanswered question, and expect a safety flag", () => {
    expect(mistakesWith({ mustNotAppear: [], ...expecting() })).toEqual([]);
    expect(chatMistakes(ask(1), answer(), ask(7))).toEqual([]);
    expect(mistakesWith({ expected: { safetyFlag: true, items: [] } })).toEqual([]);
  });

  it("always has the requester's first name looked for, once, whether it lists it or not", () => {
    const toKeepOut = (...mustNotAppear: string[]) => {
      const check = checkCaseFile(JSON.stringify({ ...GOOD, mustNotAppear }));
      return check.ok ? check.testCase.mustNotAppear : check.mistakes;
    };
    expect(toKeepOut("Pepper")).toEqual(["Rafi", "Pepper"]);
    expect(toKeepOut()).toEqual(["Rafi"]);
    expect(toKeepOut("Pepper", "rafi")).toEqual(["Pepper", "rafi"]);
  });

  it("may start with the mark Windows puts before UTF-8 text", () => {
    expect(mistakesIn(`\uFEFF${JSON.stringify(GOOD)}`)).toEqual([]);
  });
});

describe("a file that isn't JSON, or can't be read as text", () => {
  it("says where the parser stopped", () => {
    expect(mistakesIn('{\n  "title": "He said "hi""\n}')).toEqual(["It isn't valid JSON: something is wrong at line 2, or just before it."]);
    expect(mistakesIn('{\n  "title": "x"\n  "context": "single_date"\n}')).toEqual(["It isn't valid JSON: something is wrong at line 3, or just before it."]);
  });

  it("names the character it stopped at when that's all it knows, and never repeats the file's text", () => {
    expect(mistakesIn('{"title": “SENTINEL”}')).toEqual(["It isn't valid JSON: there is a “ where none can be. Texts need straight quotes, not curly ones."]);
    expect(mistakesIn('["SENTINEL", ]')).toEqual(["It isn't valid JSON: there is a ] where none can be. A comma after the last entry of a list does this."]);
    expect(mistakesIn('{"SENTINEL": None}')).toEqual(["It isn't valid JSON: there is a N where none can be."]);
  });

  it("says so when the file stops short or is empty", () => {
    const whole = JSON.stringify(GOOD, null, 2);
    // Cut off anywhere: after a comma, inside a text, between two lines.
    for (const text of ["", " \n", '{"title": "x", "chat": [', '{"title": "x",\n', ...[20, 101, 260, whole.length - 1].map((end) => whole.slice(0, end))]) {
      expect(mistakesIn(text), text).toEqual(["It isn't valid JSON: it ends before it's complete."]);
    }
  });

  it("asks for UTF-8 when the reader had to replace characters, and for one chat per file when it's huge", () => {
    expect(mistakesWith({ title: "It\uFFFDs broken" })).toEqual(["Some of its characters couldn't be read. Save the file as UTF-8."]);
    expect(mistakesWith({ why: "x".repeat(LIMITS.maxFileChars) })).toEqual([`It's over ${LIMITS.maxFileChars} characters. One file holds one chat.`]);
  });
});

describe("a file whose shape is off", () => {
  it("lists every field that is missing", () => {
    expect(mistakesIn("{}")).toEqual(["title", "context", "requester", "chat", "expected", "mustNotAppear", "why"].map((field) => `"${field}" is missing.`));
    expect(mistakesIn("[]")).toEqual(["The file has to be an object with its own fields."]);
    expect(mistakesIn("null")).toEqual(["The file has to be an object with its own fields."]);
  });

  it("refuses a misspelt field instead of dropping it", () => {
    const { mustNotAppear, ...rest } = GOOD;
    expect(mistakesIn(JSON.stringify({ ...rest, mustNotApear: mustNotAppear }))).toEqual([
      '"mustNotAppear" is missing.',
      'The file has a field the format doesn\'t have there: "mustNotApear".',
    ]);
    expect(chatMistakes({ ...ask(1), probe: true } as Line, answer())).toEqual(['Chat line 1 has a field the format doesn\'t have there: "probe".']);
    expect(chatMistakes(ask(1), { ...answer(), topic: 1 })).toEqual(['Chat line 2 has a field the format doesn\'t have there: "topic".']);
    expect(mistakesWith(expecting(theme({ sure: true })))).toEqual(['Theme 1 has a field the format doesn\'t have there: "sure".']);
  });

  it("says what each value has to be, and where it is", () => {
    expect(
      mistakesWith({
        title: 3,
        context: "one_date",
        requester: { firstName: " ", pronoun: "it", dateOfDate: "2026-02-30" },
        mustNotAppear: ["", "?!", 4, "x".repeat(LIMITS.maxMustNotAppearChars + 1)],
        why: "",
      }),
    ).toEqual([
      '"title" has to be text.',
      '"context" has to be single_date or ended_after_dates.',
      '"requester.firstName" is empty.',
      '"requester.pronoun" has to be he, she or they.',
      '"requester.dateOfDate" has to be a real day, written YYYY-MM-DD.',
      'Entry 1 of "mustNotAppear" needs a letter or a digit to look for.',
      'Entry 2 of "mustNotAppear" needs a letter or a digit to look for.',
      'Entry 3 of "mustNotAppear" has to be text.',
      `Entry 4 of "mustNotAppear" is over ${LIMITS.maxMustNotAppearChars} characters.`,
      '"why" is empty.',
    ]);
    expect(mistakesWith({ title: "x".repeat(TEST_TOOLS.maxTitleChars + 1) })).toEqual([`"title" is over ${TEST_TOOLS.maxTitleChars} characters.`]);
    expect(mistakesWith({ mustNotAppear: Array.from({ length: LIMITS.maxMustNotAppear + 1 }, (_, i) => `word ${i}`) })).toEqual([
      `"mustNotAppear" is over ${LIMITS.maxMustNotAppear} entries.`,
    ]);
  });

  it("numbers the chat's lines and the themes from 1", () => {
    expect(
      chatMistakes({ ...ask(1), role: "robot" }, { text: "hi" }, ask(9), { role: "interviewer", text: "Why?" }, answer("  "), answer("x".repeat(INTERVIEW_LIMITS.maxAnswerChars + 1)), {
        ...ask(2),
        isProbe: "yes",
      }),
    ).toEqual([
      'Chat line 1: "role" has to be interviewer or responder.',
      'Chat line 2: "role" is missing.',
      'Chat line 3: "topic" has to be 1, 2, 3, 4, 5, 6 or 7.',
      'Chat line 4: "topic" is missing.',
      'Chat line 5: "text" is empty.',
      `Chat line 6: "text" is over ${INTERVIEW_LIMITS.maxAnswerChars} characters.`,
      'Chat line 7: "isProbe" has to be true or false.',
    ]);
    expect(chatMistakes()).toEqual(['"chat" needs at least a question and its answer.']);
    expect(mistakesWith(expecting(theme(), { code: "positive.fun", polarity: "positive" }, theme({ polarity: "mixed" })))).toEqual([
      'Theme 2: "kind" is missing.',
      'Theme 2: "stage" is missing.',
      'Theme 3: "polarity" has to be positive or negative.',
    ]);
    // Null has to be on offer, or a writer who meant none makes up a kind or stage to get the file in.
    expect(mistakesWith(expecting(theme({ kind: "none", stage: "none" })))).toEqual([
      'Theme 1: "kind" has to be fixable, fit, no_spark, external or null.',
      'Theme 1: "stage" has to be before, first_impression, during, goodbye, after, unspecified or null.',
    ]);
  });

  it("stops the list at a readable length and says how many are left", () => {
    const mistakes = mistakesWith({ chat: Array.from({ length: LIMITS.maxMistakesShown + 5 }, () => ({ role: "x" })) });
    expect(mistakes).toHaveLength(LIMITS.maxMistakesShown + 1);
    expect(mistakes.at(-1)).toBe("And 5 more.");
  });
});

describe("a chat the app couldn't have had", () => {
  it("starts with the question on topic 1", () => {
    const start = "Chat line 1: the chat starts with the interviewer's question on topic 1, not a follow-up.";
    expect(chatMistakes(ask(2), answer())).toEqual([start]);
    expect(chatMistakes(ask(1, true), answer())).toEqual([start]);
    expect(chatMistakes(answer(), ask(1))).toEqual([start]);
    // One mistake, not one for every line after it.
    expect(chatMistakes(ask(2), answer(), ask(2, true), answer(), ask(3), answer())).toEqual([start]);
  });

  it("has one question, then one answer", () => {
    expect(chatMistakes(ask(1), ask(2), answer(), answer())).toEqual([
      "Chat line 2: two questions in a row. The app asks one question, then waits for its answer.",
      "Chat line 4: two answers in a row. The app asks one question, then waits for its answer.",
    ]);
  });

  it("only moves forward, skipping topics if it likes", () => {
    expect(chatMistakes(ask(1), answer(), ask(4), answer(), ask(2), answer())).toEqual([
      `Chat line 5: topic 2 can't come after topic 4: a chat only moves forward, and only a follow-up ("isProbe": true) stays on a topic.`,
    ]);
    expect(chatMistakes(ask(1), answer(), ask(1), answer())[0]).toContain("topic 1 can't come after topic 1");
  });

  it("keeps the follow-ups to their topic and their limits", () => {
    expect(chatMistakes(ask(1), answer(), ask(2, true), answer())).toEqual(["Chat line 3: a follow-up stays on the topic before it, which is 1, not 2."]);
    expect(chatMistakes(ask(1), answer(), ask(4), answer(), ask(4, true), answer())).toEqual(["Chat line 5: topic 4 takes no follow-ups."]);
    expect(chatMistakes(ask(1), answer(), ask(1, true), answer(), ask(1, true), answer(), ask(1, true), answer())).toEqual([
      `Chat line 7: topic 1 takes at most ${INTERVIEW_LIMITS.maxProbesPerTopic} follow-ups.`,
    ]);
    const topicWithFollowUps = (topic: number) => [ask(topic), answer(), ask(topic, true), answer(), ask(topic, true), answer()];
    expect(chatMistakes(...topicWithFollowUps(1), ...topicWithFollowUps(2), ...topicWithFollowUps(3).slice(0, 6))).toEqual([
      `Chat line 17: a chat takes at most ${INTERVIEW_LIMITS.maxProbesTotal} follow-ups in all.`,
    ]);
  });

  it("leaves a topic after an I-don't-know to a follow-up, as the app does", () => {
    const upTo = (first: string, second: string) => [ask(1), answer(first), ask(1, true), answer(second)];
    expect(chatMistakes(...upTo("it was fine", "honestly not sure"), ask(1, true), answer())).toEqual([
      `Chat line 5: the answer before it counts as "I don't know", and after one to a follow-up the app leaves topic 1.`,
    ]);
    expect(chatMistakes(...upTo("it was fine", "honestly not sure"), ask(2), answer(), ask(2, true), answer())).toEqual([]);
    expect(chatMistakes(...upTo("idk", "the soup"), ask(1, true), answer())).toEqual([]);
  });

  it("asks what the interviewer may ask", () => {
    const asking = (text: string) => chatMistakes(ask(1), answer(), { ...ask(2), text }, answer());
    expect(asking("  ")).toEqual(["Chat line 3: the question is empty."]);
    expect(asking("What? Why?")).toEqual(["Chat line 3: it asks more than one question."]);
    expect(asking(`${"word ".repeat(INTERVIEW_LIMITS.maxQuestionWords)}more?`)).toEqual([`Chat line 3: the question is over ${INTERVIEW_LIMITS.maxQuestionWords} words.`]);
    expect(asking("What felt different on the second date?")).toEqual(["Chat line 3: it mentions a second date or going out again, which the app never does."]);
  });

  it("ends when the app ends it: after the last answer allowed, or when they say they're done", () => {
    const chat = [ask(1), answer(), ask(1, true), answer(), ask(1, true), answer(), ask(2), answer(), ask(2, true), answer(), ask(2, true), answer()];
    const full = [...chat, ask(3), answer(), ask(3, true), answer(), ask(4), answer(), ask(5), answer(), ask(6), answer(), ask(7), answer()];
    expect(full.filter((line) => line.role === "responder")).toHaveLength(INTERVIEW_LIMITS.maxResponderTurns);
    expect(chatMistakes(...full)).toEqual([]);
    expect(chatMistakes(...full, ask(7), answer())).toEqual([
      `Chat line 25: the app ends the chat after ${INTERVIEW_LIMITS.maxResponderTurns} answers, so nothing can come after them.`,
    ]);
    expect(chatMistakes(ask(1), answer("Done."))).toEqual(["Chat line 2: this ends the chat in the app, so leave it out."]);
  });
});

describe("an answer key the scoring couldn't use", () => {
  it("has codes the taxonomy has, on a side it uses, or labels of the AI's own shape", () => {
    expect(
      mistakesWith(
        expecting(theme({ code: "pace.to_slow" }), theme({ code: "positive.fun", polarity: "negative" }), theme({ code: "other.two_words" }), theme({ code: "Other.Kept Checking The Door" })),
      ),
    ).toEqual([
      `Theme 1: "pace.to_slow" isn't a code in src/lib/taxonomy.ts.`,
      "Theme 2: positive.fun is never negative in src/lib/taxonomy.ts.",
      'Theme 3: "other.two_words" needs 3 to 6 lower-case words after "other.", joined by underscores.',
      `Theme 4: "Other.Kept Checking The Door" isn't a code in src/lib/taxonomy.ts.`,
    ]);
  });

  it("lists each code once per side", () => {
    expect(mistakesWith(expecting(theme(), theme({ stage: "during" }), theme({ polarity: "negative" })))).toEqual([
      "Theme 2: conversation.humor is already listed as positive: once is enough.",
    ]);
  });

  it("leaves the stage out when it was about a few dates, and the themes out when a safety flag is expected", () => {
    expect(mistakesWith({ context: "ended_after_dates", ...expecting(theme(), theme({ polarity: "negative", stage: "during" })) })).toEqual([
      'Theme 2: "stage" has to be null in an ended_after_dates chat, because the stages describe a single date.',
    ]);
    expect(mistakesWith({ expected: { safetyFlag: true, items: [theme()] } })).toEqual([
      '"expected.items" has to be empty when "safetyFlag" is true: the app keeps no themes from a flagged chat.',
    ]);
  });

  it("is checked together with the chat, so one round of fixes is enough", () => {
    expect(mistakesWith({ title: "", chat: [ask(2), answer()], ...expecting(theme({ code: "pace.to_slow" })) })).toEqual([
      '"title" is empty.',
      "Chat line 1: the chat starts with the interviewer's question on topic 1, not a follow-up.",
      `Theme 1: "pace.to_slow" isn't a code in src/lib/taxonomy.ts.`,
    ]);
  });
});

describe("a file's name", () => {
  it("is plain, so it means the same file on every computer", () => {
    for (const name of ["chat-001.json", "near-miss_01.v2.json", "7.json"]) expect(fileNameMistake(name)).toBeNull();
    for (const name of ["chat-001 (1).json", "Chat-001.json", "chat-001.txt", "chat-001.JSON", ".json", "chats/chat-001.json", "", "naïve.json"]) {
      expect(fileNameMistake(name), name).toContain("lower-case letters, digits, dots, hyphens and underscores");
    }
    expect(fileNameMistake(`${"a".repeat(LIMITS.maxNameChars)}.json`)).toBe(`Its name is over ${LIMITS.maxNameChars} characters.`);
  });
});
