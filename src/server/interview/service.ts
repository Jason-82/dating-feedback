import type { AppContext } from "../context";
import type { ChatMessage } from "@/lib/contracts";
import type { Pronoun, ResponderContext } from "@/lib/domain";

/**
 * STUB (foundation): the interview module replaces these bodies. Signatures are the contract that
 * the responder routes and the job runner code against; keep them stable.
 */
export const INTERVIEW_PROMPT_VERSION = "interviewer-v1";

/** Everything the interview needs about the link, resolved by the responder service. */
export interface InterviewParticipants {
  requestId: string;
  /** The requester (owner of the link). */
  userId: string;
  firstName: string;
  pronoun: Pronoun;
  /** The date of the (first) date, YYYY-MM-DD. */
  dateOfDate: string;
  context: ResponderContext;
}

export interface InterviewTurnResult {
  /** New interviewer messages to show, in order. */
  messages: ChatMessage[];
  ended: boolean;
  endKind: "closing" | "safety" | "self_harm" | "minor" | null;
}

/** Starts the interview (once per link): fixed opening plus the first script question. */
export async function startInterview(_ctx: AppContext, _p: InterviewParticipants): Promise<InterviewTurnResult> {
  throw new Error("not implemented");
}

/**
 * One responder answer in; the next question (or an ending) out. If the link is no longer live
 * (Stop, expiry, the requester deleted the date), the interview ends with the closing message and
 * what was said so far still goes to extraction.
 */
export async function submitAnswer(_ctx: AppContext, _p: InterviewParticipants, _text: string): Promise<InterviewTurnResult> {
  throw new Error("not implemented");
}

/** The responder tapped End. */
export async function endInterview(_ctx: AppContext, _p: InterviewParticipants): Promise<InterviewTurnResult> {
  throw new Error("not implemented");
}

/** Job: ends interviews the responder abandoned past the 10-minute cap. Returns how many it ended. */
export async function sweepStaleInterviews(_ctx: AppContext): Promise<number> {
  throw new Error("not implemented");
}
