import type { AppContext } from "../context";

/** STUB (foundation): the extraction module replaces these bodies; keep the signatures. */
export const EXTRACTION_VERSION = "extraction-v1";

/**
 * Job handler for `extract_interview`. Idempotent. Returns "done" or "skipped"; throws on a
 * retryable failure (the job runner retries with backoff, then calls markExtractionFailed).
 */
export async function runExtraction(_ctx: AppContext, _interviewId: string): Promise<"done" | "skipped"> {
  throw new Error("not implemented");
}

/** Called by the job runner when extraction has failed for the last time. */
export async function markExtractionFailed(_ctx: AppContext, _interviewId: string): Promise<void> {
  throw new Error("not implemented");
}
