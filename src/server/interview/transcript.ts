import type { FieldCrypto } from "../crypto/fields";
import type { ChatMessage } from "@/lib/contracts";

/**
 * The interview transcript, stored field-encrypted in interviews.transcript_enc (AAD
 * `interviews:transcript:<interviewId>`) and deleted 14 days after the interview.
 * Shared by the interview engine (writes it), the responder state (resumes the visible chat),
 * extraction (reads it) and safety reports (snapshots it). Never log any of it.
 */
export interface TranscriptEntry {
  role: "interviewer" | "responder";
  text: string;
  /** What produced this entry. "command" is the responder typing "done" (not counted as a turn). */
  kind: "opening" | "question" | "closing" | "safety" | "self_harm" | "minor" | "answer" | "command";
  /** Interviewer questions: the script topic (1-7) and whether it was a follow-up. */
  topic?: number;
  isProbe?: boolean;
  /** Fixed script text used instead of model output (fallback), for quality review. */
  fixed?: boolean;
  at: string;
}

export interface Transcript {
  v: 1;
  entries: TranscriptEntry[];
}

export const EMPTY_TRANSCRIPT: Transcript = { v: 1, entries: [] };

const aad = (interviewId: string) => ({ table: "interviews", column: "transcript", id: interviewId });

export function encryptTranscript(crypto: FieldCrypto, interviewId: string, transcript: Transcript): string {
  return crypto.encryptJson(transcript, aad(interviewId));
}

export function decryptTranscript(crypto: FieldCrypto, interviewId: string, envelope: string | null): Transcript | null {
  if (!envelope) return null;
  return crypto.decryptJson<Transcript>(envelope, aad(interviewId));
}

/** The chat as the responder saw it. */
export function visibleMessages(transcript: Transcript | null): ChatMessage[] {
  if (!transcript) return [];
  return transcript.entries.map((entry) => ({ role: entry.role, text: entry.text }));
}

/** Responder answers that count as content (excludes the "done" command). */
export function responderAnswers(transcript: Transcript | null): TranscriptEntry[] {
  return transcript?.entries.filter((e) => e.role === "responder" && e.kind === "answer") ?? [];
}
