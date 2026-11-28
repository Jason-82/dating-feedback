import { INTERVIEW_LIMITS, type Pronoun, type ResponderContext } from "@/lib/domain";

/**
 * The interview script (spec: AI interviewer > Script), verbatim. The model may adapt a question's
 * wording; these fixed texts are what the server sends on its own: the first question (no model
 * call), and the replacement whenever a model reply fails validation or breaks a rule. Versioned
 * together with the prompt: change a text here and bump INTERVIEW_PROMPT_VERSION.
 */
export const TOPICS = [1, 2, 3, 4, 5, 6, 7] as const;
export type Topic = (typeof TOPICS)[number];
export const FIRST_TOPIC: Topic = 1;
export const LAST_TOPIC: Topic = 7;

/** Who the questions are about, and which variant of the script applies. */
export interface ScriptSubject {
  firstName: string;
  pronoun: Pronoun;
  context: ResponderContext;
  /**
   * The quick option on this device already said when their interest changed (a named moment), so
   * topic 2 skips the timing question and asks its follow-up (spec: Responder: interview, step 1).
   */
  turningPointKnown?: boolean;
}

const TURNING_POINT_FOLLOW_UP = "What happened right then?";

interface ScriptTopic {
  name: string;
  question: (subject: ScriptSubject) => string;
  /** The table's "Follow-up if vague" column. Empty means the topic takes no follow-ups. */
  followUps: readonly string[];
}

const SCRIPT: Record<Topic, ScriptTopic> = {
  1: {
    name: "Best part",
    question: (s) =>
      s.context === "ended_after_dates" ? "What was the best part of your time together?" : "What was the best part of the date?",
    followUps: ["What made that good?"],
  },
  2: {
    name: "Turning point",
    question: (s) => {
      if (s.context === "ended_after_dates") return "Was there a point where things changed for you?";
      if (s.turningPointKnown) return TURNING_POINT_FOLLOW_UP;
      return "Was there a moment your interest changed: before you met, early on, later in the date, the goodbye, or the texting after?";
    },
    followUps: [TURNING_POINT_FOLLOW_UP],
  },
  3: {
    name: "Specifics",
    // The table gives topic 3 no question of its own ("Follows topic 2"), so its first follow-up is the question.
    question: () => "What did that look like?",
    followUps: ["What did that look like?", "If a friend asked what was off, what would you say?"],
  },
  4: {
    name: "Fit or fixable",
    question: (s) => `Is that more about fit, who ${s.firstName} is, or something ${s.pronoun} could do differently?`,
    followUps: [],
  },
  5: {
    name: "How they came across",
    question: (s) => `Anything about how ${s.firstName} came across: conversation, energy, confidence, style?`,
    followUps: ["Can you give an example?"],
  },
  6: {
    name: "One change",
    question: (s) => `If ${s.firstName} could change one thing on future dates, what would matter most?`,
    followUps: [],
  },
  7: {
    name: "Keep doing",
    question: (s) => `Anything ${s.pronoun} should keep doing?`,
    followUps: [],
  },
};

export function isTopic(value: number): value is Topic {
  return (TOPICS as readonly number[]).includes(value);
}

/** The table's topic name ("Turning point"), shown to the model with the interview state. */
export function topicName(topic: Topic): string {
  return SCRIPT[topic].name;
}

/** The script's own question for a topic, with the first name, pronoun and context filled in. */
export function fixedQuestion(topic: Topic, subject: ScriptSubject): string {
  return SCRIPT[topic].question(subject);
}

/** The topic after this one, or null after the last. */
export function nextTopic(topic: Topic): Topic | null {
  return topic === LAST_TOPIC ? null : ((topic + 1) as Topic);
}

/** Follow-ups a topic allows: the behavior rules' 2 where the table has a follow-up, none where it says "None". */
export function followUpLimit(topic: Topic): number {
  return SCRIPT[topic].followUps.length > 0 ? INTERVIEW_LIMITS.maxProbesPerTopic : 0;
}

/** The table's follow-up for a topic, skipping one that would repeat the topic's own question; null if it has none. */
export function scriptFollowUp(topic: Topic, subject: ScriptSubject): string | null {
  const own = fixedQuestion(topic, subject);
  return SCRIPT[topic].followUps.find((followUp) => followUp !== own) ?? null;
}
