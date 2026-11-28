import type { z } from "zod";
import { api } from "@/lib/api-client";
import type { CloseBody, ConsentResponse, InterviewTurnResponse, QuickBody, SafetyBody } from "@/lib/contracts";
import { interviewClosing, interviewOpening } from "@/lib/copy";
import type { Pronoun, ResponderContext } from "@/lib/domain";

/**
 * Everything the responder pages send, behind one interface with two implementations: the API for
 * a real link, and a local simulation for previews (the owner's own link, and /r/preview). The
 * preview never touches the network, so nothing an owner taps can be saved or counted.
 */

export type ConsentResult = z.infer<typeof ConsentResponse>;
export type CloseReason = z.infer<typeof CloseBody>["reason"];
export type SafetyReport = z.infer<typeof SafetyBody>;
export type TurnResult = InterviewTurnResponse;
export type EndKind = NonNullable<TurnResult["endKind"]>;

export interface ResponderTransport {
  consent(ageConfirmed: boolean): Promise<ConsentResult>;
  sendQuick(answers: QuickBody): Promise<void>;
  startChat(): Promise<TurnResult>;
  sendAnswer(text: string): Promise<TurnResult>;
  endChat(): Promise<TurnResult>;
  close(reason: CloseReason): Promise<void>;
  reportSafety(report: SafetyReport): Promise<void>;
}

/** The real thing: same-origin calls to /api/r/{token}/... (cookies ride along). */
export function apiTransport(token: string, consentVersion: string): ResponderTransport {
  const base = `/api/r/${encodeURIComponent(token)}`;
  const post = <T>(path: string, body?: unknown) => api<T>(`${base}${path}`, body === undefined ? { method: "POST" } : { body });
  return {
    consent: (ageConfirmed) => post<ConsentResult>("/consent", { ageConfirmed, consentVersion }),
    sendQuick: async (answers) => {
      await post("/quick", answers);
    },
    startChat: () => post<TurnResult>("/interview"),
    sendAnswer: (text) => post<TurnResult>("/interview/message", { text }),
    endChat: () => post<TurnResult>("/interview/end"),
    close: async (reason) => {
      await post("/close", { reason });
    },
    reportSafety: async (report) => {
      await post("/safety", report);
    },
  };
}

export interface PreviewSubject {
  firstName: string;
  pronoun: Pronoun;
  context: ResponderContext;
}

/** How long the preview's interviewer "types", so the owner sees the indicator a responder sees. */
export const PREVIEW_TYPING_MS = 700;

/**
 * The preview: every call answers locally. The chat walks through the script's own questions
 * (no model), and "done" or End closes it with the fixed closing.
 */
export function previewTransport(subject: PreviewSubject, typingMs: number = PREVIEW_TYPING_MS): ResponderTransport {
  const questions = previewQuestions(subject);
  let asked = 0;
  const interviewer = (text: string) => ({ role: "interviewer" as const, text });
  const closing = (): TurnResult => ({ messages: [interviewer(interviewClosing(subject.firstName))], ended: true, endKind: "closing" });

  return {
    consent: async (ageConfirmed) => (ageConfirmed ? { ok: true } : { ended: "under_18" }),
    sendQuick: async () => {},
    startChat: async () => {
      asked = 1;
      return {
        messages: [interviewer(interviewOpening(subject.firstName, subject.context)), interviewer(questions[0]!)],
        ended: false,
        endKind: null,
      };
    },
    sendAnswer: async (text) => {
      await pause(typingMs);
      if (isDone(text) || asked >= questions.length) return closing();
      const next = questions[asked]!;
      asked += 1;
      return { messages: [interviewer(next)], ended: false, endKind: null };
    },
    endChat: async () => closing(),
    close: async () => {},
    reportSafety: async () => {},
  };
}

/**
 * The script's fixed questions (spec: AI interviewer > Script), for the preview only. The server
 * keeps its own copy in src/server/interview/script.ts; the live chat never uses this list.
 */
export function previewQuestions({ firstName, pronoun, context }: PreviewSubject): string[] {
  const ending = context === "ended_after_dates";
  return [
    ending ? "What was the best part of your time together?" : "What was the best part of the date?",
    ending
      ? "Was there a point where things changed for you?"
      : "Was there a moment your interest changed: before you met, early on, later in the date, the goodbye, or the texting after?",
    "What did that look like?",
    `Is that more about fit, who ${firstName} is, or something ${pronoun} could do differently?`,
    `Anything about how ${firstName} came across: conversation, energy, confidence, style?`,
    `If ${firstName} could change one thing on future dates, what would matter most?`,
    `Anything ${pronoun} should keep doing?`,
  ];
}

/** "done", "Done.", "'done'": the opening tells people they can type it to stop. */
function isDone(text: string): boolean {
  return text.trim().toLowerCase().replace(/^["'`]+/, "").replace(/["'`.!\s]+$/, "") === "done";
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
