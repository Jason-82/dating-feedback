import type { AppContext } from "../context";

/** STUB (foundation): the dates module replaces these bodies; keep the signatures. */

/**
 * Daily: queues the one no-reply reminder (dedupe key `reminder:<dateId>`) for every date that is
 * still "waiting" 7+ days after the ask in the requester's time zone, has no link, belongs to an active
 * requester, has never been reminded, and wasn't logged after the link offer had already opened.
 * Returns how many it queued.
 */
export async function queueNoReplyReminders(_ctx: AppContext): Promise<number> {
  throw new Error("not implemented");
}

/** Job handler for `send_no_reply_reminder`: re-checks every condition, then sends the reminder (never the private label). */
export async function sendNoReplyReminder(_ctx: AppContext, _dateId: string): Promise<void> {
  throw new Error("not implemented");
}
