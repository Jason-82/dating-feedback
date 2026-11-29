import { registerDefaultFakeHandler, type FakeHandler } from "../llm/fake";
import type { LlmJsonRequest } from "../llm/types";
import type { Polarity, Stage } from "@/lib/domain";
import { displayLine, kindForCode } from "@/lib/taxonomy";
import { readLinkContext, readResponderTexts } from "./prompt";
import { EXTRACTION_MAX_ITEMS, type ExtractionReply, type Specificity } from "./schema";

/**
 * A deterministic stand-in for the extraction model, so `npm run dev` codes interviews without an
 * API key. It reads only the responder answers inside the request's <responder> tags and maps a
 * small table of phrases to taxonomy codes. Its paraphrase is the code's fixed display line, never
 * the responder's words. Its replies pass the module's own validation unchanged.
 *
 * Registered as the default "extraction" handler when this file is imported (llm/fake-defaults.ts
 * does that for local development; tests import it directly), and for "extraction_experiment" too, so
 * the test environment's re-runs code a chat the same way.
 */

interface PhraseRule {
  pattern: RegExp;
  code: string;
  polarity: Polarity;
}

/** Most specific phrases first; each rule codes at most once per interview. */
const PHRASE_RULES: readonly PhraseRule[] = [
  { pattern: /\btexted too much\b|\btoo many texts\b/i, code: "followup.too_much", polarity: "negative" },
  { pattern: /\beasy to talk/i, code: "positive.easy_to_talk_to", polarity: "positive" },
  { pattern: /\bgood listener\b|\breally listened\b/i, code: "conversation.listening", polarity: "positive" },
  { pattern: /\bfunny\b|\bmade me laugh\b/i, code: "conversation.humor", polarity: "positive" },
  { pattern: /\brespectful\b/i, code: "positive.respectful", polarity: "positive" },
  { pattern: /\b(?:work|job|office|boss)\b/i, code: "conversation.work_talk", polarity: "negative" },
  { pattern: /\blate\b/i, code: "planning.late", polarity: "negative" },
  { pattern: /\bphone\b/i, code: "conversation.phone", polarity: "negative" },
  { pattern: /\bnervous\b/i, code: "energy.nerves", polarity: "negative" },
  { pattern: /\barrogant\b|\bcocky\b/i, code: "energy.arrogance", polarity: "negative" },
  { pattern: /\btoo far\b|\bfar away\b/i, code: "fit.distance", polarity: "negative" },
  { pattern: /\bnot ready\b|\bbad timing\b|\bseeing someone\b/i, code: "other.external", polarity: "negative" },
  { pattern: /\b(?:spark|chemistry|click|clicked)\b/i, code: "other.no_spark", polarity: "negative" },
];

/** Words that place a moment on the date, checked in order. */
const STAGE_RULES: readonly { pattern: RegExp; stage: Stage }[] = [
  { pattern: /\bbefore (?:we|i) met\b|\bbefore meeting\b|\bbefore the date\b/i, stage: "before" },
  { pattern: /\bearly on\b|\bat the start\b|\bat first\b|\bright away\b|\bfirst few minutes\b/i, stage: "first_impression" },
  { pattern: /\blater in the date\b|\bduring\b|\bhalfway\b|\bover dinner\b/i, stage: "during" },
  { pattern: /\bgoodbye\b|\bend of the night\b|\bsaying bye\b/i, stage: "goodbye" },
  { pattern: /\btexting after\b|\btexts? after\b|\bafter the date\b|\bafterwards?\b/i, stage: "after" },
];

/** Phrases that make the fake flag safety, so the safety path can be tried locally. */
const SAFETY_PATTERN = /\b(?:unsafe|scared|threaten(?:ed|ing)?|forced me|wouldn't let me leave|followed me|stalk(?:ed|ing)?)\b/i;

/** An answer this long counts as a concrete moment (specificity 2). */
const LONG_ANSWER_WORDS = 15;
const FAKE_CONFIDENCE = 0.8;

function stageIn(text: string): Stage | null {
  return STAGE_RULES.find((rule) => rule.pattern.test(text))?.stage ?? null;
}

function specificityOf(answer: string): Specificity {
  return answer.trim().split(/\s+/).length >= LONG_ANSWER_WORDS ? 2 : 1;
}

type FakeItem = ExtractionReply["items"][number];

/** One item per phrase rule, from the first answer that mentions it. */
function itemsFor(answers: readonly string[]): FakeItem[] {
  const items: FakeItem[] = [];
  for (const rule of PHRASE_RULES) {
    const answer = answers.find((text) => rule.pattern.test(text));
    if (answer === undefined) continue;
    items.push({
      code: rule.code,
      polarity: rule.polarity,
      kind: kindForCode(rule.code),
      stage: stageIn(answer) ?? "unspecified",
      paraphrase: displayLine(rule.code, rule.polarity),
      specificity: specificityOf(answer),
      confidence: FAKE_CONFIDENCE,
    });
  }
  return items.slice(0, EXTRACTION_MAX_ITEMS);
}

function lastUserMessage(request: LlmJsonRequest): string {
  return request.messages.filter((message) => message.role === "user").at(-1)?.content ?? "";
}

/** The reply the fake model writes for an extraction request, as the JSON text a model would return. */
export function fakeExtractionReply(request: LlmJsonRequest): string {
  const message = lastUserMessage(request);
  const answers = readResponderTexts(message);
  if (answers.some((text) => SAFETY_PATTERN.test(text))) {
    return JSON.stringify({ safety_flag: true, turning_point_stage: "unspecified", items: [] });
  }
  const singleDate = readLinkContext(message) === "single_date";
  const turningPoint = singleDate ? (answers.map(stageIn).find((stage) => stage !== null) ?? "unspecified") : "unspecified";
  return JSON.stringify({ safety_flag: false, turning_point_stage: turningPoint, items: itemsFor(answers) });
}

export const fakeExtractionHandler: FakeHandler = (request) => fakeExtractionReply(request);

registerDefaultFakeHandler("extraction", fakeExtractionHandler);
registerDefaultFakeHandler("extraction_experiment", fakeExtractionHandler);
