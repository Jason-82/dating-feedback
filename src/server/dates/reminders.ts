import type { AppContext } from "../context";

/** STUB (foundation): the dates module replaces these bodies; keep the signatures. */

/**
 * Daily: every date still "waiting" whose ask was 7+ days before `today` (YYYY-MM-DD, UTC) moves to
 * "no_reply" and gets its one reminder email queued (dedupe key `reminder:<dateId>`). Returns how many moved.
 */
export async function advanceNoReplyDates(_ctx: AppContext, _today: string): Promise<number> {
  throw new Error("not implemented");
}

/** Job handler for `send_no_reply_reminder`: sends the reminder if the date is still no_reply and the requester is active. */
export async function sendNoReplyReminder(_ctx: AppContext, _dateId: string): Promise<void> {
  throw new Error("not implemented");
}
