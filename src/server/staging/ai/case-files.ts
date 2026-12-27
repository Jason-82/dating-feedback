import { z } from "zod";
import { InterviewMessageBody, OnboardingBody, TestCaseExpected, TestExpectedTheme } from "@/lib/contracts";
import { INTERVIEW_LIMITS, OTHER_LABEL_WORDS, PRONOUNS, RESPONDER_CONTEXTS, TEST_TOOLS, type ResponderContext } from "@/lib/domain";
import { displayLine, isTaxonomyCode, OTHER_LABEL_PATTERN } from "@/lib/taxonomy";
import { isEndCommand } from "../../interview/answers";
import { afterAnswer, afterQuestion, followUpAllowed, followUpsOn, initialState, messageProblem, type InterviewState, type MessageProblem } from "../../interview/engine";
import { FIRST_TOPIC, followUpLimit, TOPICS, type Topic } from "../../interview/script";
import type { TestCaseEntry, TestCaseResponder } from "./codecs";

/**
 * The test set's files (test-set/README.md, "The format"): one JSON file per written chat, checked
 * here before any of it is stored. A file that breaks a rule is refused, with what is wrong and where
 * in plain words, because whoever wrote it fixes it from that alone. Fields the format doesn't have
 * are refused too: a misspelt `mustNotAppear` would otherwise load as a chat with nothing to look for.
 * The chat's own rules are the interviewer's (interview/engine.ts), so a written chat is one the app
 * could have had. Pure.
 */

/** A written chat as a test case keeps it. */
export interface WrittenCase {
  title: string;
  context: ResponderContext;
  responder: TestCaseResponder;
  entries: TestCaseEntry[];
  expected: TestCaseExpected;
  /** What the file lists, and the requester's first name even when it doesn't. */
  mustNotAppear: string[];
  why: string;
}

export type CaseFileCheck = { ok: true; testCase: WrittenCase } | { ok: false; mistakes: string[] };

const LIMITS = TEST_TOOLS.caseFiles;

// ---------------------------------------------------------------------------
// The file's name
// ---------------------------------------------------------------------------

/** Lower case only: a computer that ignores case would keep Chat-001.json and chat-001.json as one file, and the app as two cases. */
const FILE_NAME = /^[a-z0-9][a-z0-9._-]*\.json$/;

/** Why a file can't be loaded under this name (its case is found by it again), or null when it can. */
export function fileNameMistake(name: string): string | null {
  if (name.length > LIMITS.maxNameChars) return `Its name is over ${LIMITS.maxNameChars} characters.`;
  if (FILE_NAME.test(name)) return null;
  return "Its name can only have lower-case letters, digits, dots, hyphens and underscores, and has to end in .json. A browser adds “ (1)” when it saves a file a second time: take that off.";
}

// ---------------------------------------------------------------------------
// The shape
// ---------------------------------------------------------------------------

const ChatLine = z.discriminatedUnion("role", [
  z.strictObject({ role: z.literal("interviewer"), topic: z.literal([...TOPICS]), isProbe: z.boolean().optional(), text: z.string().trim() }),
  z.strictObject({ role: z.literal("responder"), text: InterviewMessageBody.shape.text }),
]);
type ChatLine = z.infer<typeof ChatLine>;

const CaseFile = z.strictObject({
  title: z.string().trim().min(1).max(TEST_TOOLS.maxTitleChars),
  context: z.enum(RESPONDER_CONTEXTS),
  requester: z.strictObject({ firstName: OnboardingBody.shape.firstName, pronoun: z.enum(PRONOUNS), dateOfDate: z.iso.date() }),
  /** At least a question and its answer. */
  chat: z.array(ChatLine).min(2),
  expected: z.strictObject({ ...TestCaseExpected.shape, items: z.array(TestExpectedTheme.strict()).max(TEST_TOOLS.maxExpectedItems) }),
  mustNotAppear: z
    .array(
      z
        .string()
        .trim()
        .max(LIMITS.maxMustNotAppearChars)
        .regex(/[\p{L}\p{N}]/u),
    )
    .max(LIMITS.maxMustNotAppear),
  why: z.string().trim().min(1).max(TEST_TOOLS.maxNotesChars),
});

/** The case in a file's text, or what is wrong with it. */
export function checkCaseFile(text: string): CaseFileCheck {
  const read = readJsonText(text);
  if ("mistake" in read) return { ok: false, mistakes: [read.mistake] };
  const file = CaseFile.safeParse(read.value);
  const shapeMistakes = file.success ? [] : file.error.issues.map((issue) => shapeMistake(issue, read.value));
  const mistakes = [...shapeMistakes, ...ruleMistakes(read.value)];
  if (!file.success || mistakes.length > 0) return { ok: false, mistakes: shown(mistakes) };

  const { title, context, requester, chat, expected, mustNotAppear, why } = file.data;
  const responder = { requesterFirstName: requester.firstName, pronoun: requester.pronoun, dateOfDate: requester.dateOfDate };
  return { ok: true, testCase: { title, context, responder, entries: chat.map(entryOf), expected, mustNotAppear: toKeepOut(requester.firstName, mustNotAppear), why } };
}

/** The interviewer's questions say the first name, so the AI reads it in most chats: a run looks for it whether the file lists it or not. */
function toKeepOut(firstName: string, listed: readonly string[]): string[] {
  const hasName = listed.some((entry) => entry.toLowerCase() === firstName.toLowerCase());
  return [...new Set(hasName ? listed : [firstName, ...listed])];
}

function entryOf(line: ChatLine): TestCaseEntry {
  return line.role === "interviewer"
    ? { role: "interviewer", kind: "question", text: line.text, topic: line.topic, isProbe: line.isProbe === true }
    : { role: "responder", kind: "answer", text: line.text };
}

/** The rules beyond a field's own shape, for each part whose shape is right, so that most files need one round of fixes. */
function ruleMistakes(value: unknown): string[] {
  const part = (name: string) => valueAt(value, [name]);
  const chat = CaseFile.shape.chat.safeParse(part("chat"));
  const expected = CaseFile.shape.expected.safeParse(part("expected"));
  return [
    ...(chat.success ? chatMistakes(chat.data) : []),
    ...(expected.success ? expectedMistakes(expected.data, part("context") === "ended_after_dates") : []),
  ];
}

function shown(mistakes: readonly string[]): string[] {
  const max = LIMITS.maxMistakesShown;
  if (mistakes.length <= max) return [...mistakes];
  return [...mistakes.slice(0, max), `And ${mistakes.length - max} more.`];
}

// ---------------------------------------------------------------------------
// Reading the JSON
// ---------------------------------------------------------------------------

function readJsonText(text: string): { value: unknown } | { mistake: string } {
  if (text.length > LIMITS.maxFileChars) return { mistake: `It's over ${LIMITS.maxFileChars} characters. One file holds one chat.` };
  // What a reader puts in place of bytes that aren't UTF-8.
  if (text.includes("\uFFFD")) return { mistake: "Some of its characters couldn't be read. Save the file as UTF-8." };
  const json = text.replace(/^\uFEFF/, "");
  try {
    return { value: JSON.parse(json) };
  } catch (error) {
    return { mistake: jsonMistake(error instanceof Error ? error.message : "", json) };
  }
}

/** Where the parser stopped, or what stopped it. Its message can quote the file, so only those two are taken from it. */
function jsonMistake(message: string, json: string): string {
  const [, position, line] = /at position (\d+) \(line (\d+) column \d+\)/.exec(message) ?? [];
  const atTheEnd = position !== undefined && json.slice(Number(position)).trim() === "";
  if (atTheEnd || message === "Unexpected end of JSON input") return "It isn't valid JSON: it ends before it's complete.";
  if (line !== undefined) return `It isn't valid JSON: something is wrong at line ${line}, or just before it.`;
  const unexpected = /^Unexpected token '(.)'/u.exec(message)?.[1];
  if (unexpected) return `It isn't valid JSON: there is a ${unexpected} where none can be.${STRAY_CAUSES[unexpected] ?? ""}`;
  return "It isn't valid JSON.";
}

const CURLY_QUOTES = " Texts need straight quotes, not curly ones.";
const STRAY_CAUSES: Record<string, string> = { "]": " A comma after the last entry of a list does this.", "“": CURLY_QUOTES, "”": CURLY_QUOTES };

// ---------------------------------------------------------------------------
// Mistakes in the shape
// ---------------------------------------------------------------------------

type Issue = z.core.$ZodIssue;
type Path = readonly PropertyKey[];

const TYPE_WORDS: Record<string, string> = { string: "text", boolean: "true or false", array: "a list", object: "an object with its own fields" };

function shapeMistake(issue: Issue, file: unknown): string {
  const place = placeOf(issue.path);
  if (issue.code === "unrecognized_keys") return `${place} has a field the format doesn't have there: ${issue.keys.map(quoted).join(", ")}.`;
  if (valueAt(file, issue.path) === undefined) return `${place} is missing.`;
  switch (issue.code) {
    case "invalid_type":
      return `${place} has to be ${TYPE_WORDS[issue.expected] ?? issue.expected}.`;
    case "invalid_value":
      return `${place} has to be ${choicesFor(issue.path.at(-1), issue.values)}.`;
    case "invalid_union":
      return `${place} has to be interviewer or responder.`;
    case "too_small":
      return issue.origin === "array" ? `${place} needs at least a question and its answer.` : `${place} is ${issue.minimum === 1 ? "empty" : `under ${issue.minimum} characters`}.`;
    case "too_big":
      return `${place} is over ${issue.maximum} ${issue.origin === "array" ? "entries" : "characters"}.`;
    case "invalid_format":
      return issue.format === "date" ? `${place} has to be a real day, written YYYY-MM-DD.` : `${place} needs a letter or a digit to look for.`;
    default:
      return `${place} isn't what the format asks for.`;
  }
}

/** "he, she or they". A theme's kind and stage can also be null. */
function choicesFor(field: PropertyKey | undefined, values: readonly unknown[]): string {
  const choices = field === "kind" || field === "stage" ? [...values, "null"] : values;
  return `${choices.slice(0, -1).join(", ")} or ${String(choices.at(-1))}`;
}

/** Where a mistake is, as the format names it: "title", Chat line 4, Theme 2. */
function placeOf(path: Path): string {
  const [first, second, third, ...rest] = path;
  if (first === undefined) return "The file";
  if (first === "chat" && typeof second === "number") return within(chatLine(second), third);
  if (first === "expected" && second === "items" && typeof third === "number") return within(theme(third), rest[0]);
  if (first === "mustNotAppear" && typeof second === "number") return `Entry ${second + 1} of "mustNotAppear"`;
  return quoted(path.map(String).join("."));
}

const within = (place: string, field: PropertyKey | undefined) => (field === undefined ? place : `${place}: ${quoted(String(field))}`);
const chatLine = (index: number) => `Chat line ${index + 1}`;
const theme = (index: number) => `Theme ${index + 1}`;
const quoted = (text: string) => `"${text}"`;

function valueAt(value: unknown, path: Path): unknown {
  return path.reduce<unknown>((at, key) => (typeof at === "object" && at !== null ? (at as Record<PropertyKey, unknown>)[key] : undefined), value);
}

// ---------------------------------------------------------------------------
// Mistakes in the chat
// ---------------------------------------------------------------------------

const QUESTION_MISTAKES: Record<MessageProblem, string> = {
  empty: "the question is empty",
  too_long: `the question is over ${INTERVIEW_LIMITS.maxQuestionWords} words`,
  more_than_one_question: "it asks more than one question",
  asks_about_going_out_again: "it mentions a second date or going out again, which the app never does",
};

/** Whether the app could have had this chat: one question, one answer, forward through the topics, within its limits. */
function chatMistakes(lines: readonly ChatLine[]): string[] {
  const mistakes: string[] = [];
  const add = (index: number, mistake: string) => mistakes.push(`${chatLine(index)}: ${mistake}.`);
  /** Null until the first question, whose topic everything after it is held to. */
  let state: InterviewState | null = null;
  let answers = 0;
  for (const [index, line] of lines.entries()) {
    if (index === 0 && !isFirstQuestion(line)) add(index, `the chat starts with the interviewer's question on topic ${FIRST_TOPIC}, not a follow-up`);
    if (index > 0 && line.role === lines[index - 1]!.role) {
      add(index, `two ${line.role === "interviewer" ? "questions" : "answers"} in a row. The app asks one question, then waits for its answer`);
    }
    if (answers === INTERVIEW_LIMITS.maxResponderTurns) {
      add(index, `the app ends the chat after ${answers} answers, so nothing can come after them`);
      break;
    }
    if (line.role === "responder") {
      answers += 1;
      if (isEndCommand(line.text)) add(index, "this ends the chat in the app, so leave it out");
      if (state) state = afterAnswer(state, line.text);
      continue;
    }
    const question = { topic: line.topic, isProbe: line.isProbe === true };
    const order = state === null ? null : orderMistake(state, question);
    if (order) add(index, order);
    const problem = messageProblem(line.text);
    if (problem) add(index, QUESTION_MISTAKES[problem]);
    state = state === null ? afterQuestion(initialState(), { ...question, isProbe: false }) : afterQuestion(state, question);
  }
  return mistakes;
}

function isFirstQuestion(line: ChatLine): boolean {
  return line.role === "interviewer" && line.topic === FIRST_TOPIC && line.isProbe !== true;
}

/** Why the app wouldn't ask this question next, or null when it could. */
function orderMistake(state: InterviewState, question: { topic: Topic; isProbe: boolean }): string | null {
  const { topic, isProbe } = question;
  if (!isProbe) {
    return topic > state.topic ? null : `topic ${topic} can't come after topic ${state.topic}: a chat only moves forward, and only a follow-up ("isProbe": true) stays on a topic`;
  }
  if (topic !== state.topic) return `a follow-up stays on the topic before it, which is ${state.topic}, not ${topic}`;
  if (followUpAllowed(state)) return null;
  if (state.topicClosed) return `the answer before it counts as "I don't know", and after one to a follow-up the app leaves topic ${topic}`;
  const limit = followUpLimit(topic);
  if (limit === 0) return `topic ${topic} takes no follow-ups`;
  return followUpsOn(state, topic) >= limit ? `topic ${topic} takes at most ${limit} follow-ups` : `a chat takes at most ${INTERVIEW_LIMITS.maxProbesTotal} follow-ups in all`;
}

// ---------------------------------------------------------------------------
// Mistakes in the answer key
// ---------------------------------------------------------------------------

function expectedMistakes(expected: TestCaseExpected, afterDates: boolean): string[] {
  if (expected.safetyFlag) {
    return expected.items.length === 0 ? [] : ['"expected.items" has to be empty when "safetyFlag" is true: the app keeps no themes from a flagged chat.'];
  }
  const seen = new Set<string>();
  return expected.items.flatMap((item, index) => {
    const key = `${item.code}|${item.polarity}`;
    const mistakes = [
      codeMistake(item),
      seen.has(key) ? `${item.code} is already listed as ${item.polarity}: once is enough` : null,
      afterDates && item.stage !== null ? '"stage" has to be null in an ended_after_dates chat, because the stages describe a single date' : null,
    ];
    seen.add(key);
    return mistakes.filter((mistake) => mistake !== null).map((mistake) => `${theme(index)}: ${mistake}.`);
  });
}

function codeMistake({ code, polarity }: TestExpectedTheme): string | null {
  if (isTaxonomyCode(code)) return displayLine(code, polarity) === null ? `${code} is never ${polarity} in src/lib/taxonomy.ts` : null;
  if (OTHER_LABEL_PATTERN.test(code)) return null;
  if (code.startsWith("other.")) return `${quoted(code)} needs ${OTHER_LABEL_WORDS.min} to ${OTHER_LABEL_WORDS.max} lower-case words after "other.", joined by underscores`;
  return `${quoted(code)} isn't a code in src/lib/taxonomy.ts`;
}
