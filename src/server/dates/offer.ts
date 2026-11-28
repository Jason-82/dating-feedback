import type { DateSummary } from "@/lib/contracts";
import { NO_REPLY_WAIT_DAYS, type DateOutcome, type DisplayOutcome, type TemplateId } from "@/lib/domain";
import { addDaysToDay } from "../reports/periods";
import type { CalendarDay } from "./today";

/**
 * The ask-first rules (spec revision 2: core rule 3): the app offers a feedback link only after a no,
 * after an ending, or once 7 days have passed since the ask with no reply. "No reply" is never
 * stored; it is derived here from a waiting outcome and the day they asked, and the link offer, the
 * dashboard's displayed outcome, the reminder email and the yes-rate stats all use this one rule, so
 * they can never disagree about whether a date counts as no reply yet.
 *
 * Pure functions: `today` is the requester's calendar day (./today.ts), passed in by the caller.
 */

export type LinkOffer = DateSummary["linkOffer"];
export type LinkOfferReason = NonNullable<LinkOffer["reason"]>;

/** The two fields of a date the rules read. */
export interface OutcomeState {
  outcome: DateOutcome | null;
  /** The day they asked for a second date; set whenever the outcome is waiting. */
  askedOn: CalendarDay | null;
}

/**
 * Templates the requester may pick when making the link: the suggested one, "link only" (their own
 * words), and for an ending also the after-a-no text, which fits an ending they were told about.
 */
const TEMPLATES_BY_REASON: Record<LinkOfferReason, readonly TemplateId[]> = {
  outcome_no: ["after_no", "link_only"],
  outcome_ended: ["after_ended", "after_no", "link_only"],
  no_reply: ["after_silence", "link_only"],
};

/** The day a "No reply yet" date counts as no reply, and its link offer opens: the day they asked + 7. */
export function noReplyOn(askedOn: CalendarDay): CalendarDay {
  return addDaysToDay(askedOn, NO_REPLY_WAIT_DAYS);
}

/** True once a waiting date has gone 7 days without a reply, counted in the requester's days. */
export function isNoReply(date: OutcomeState, today: CalendarDay): boolean {
  return date.outcome === "waiting" && date.askedOn !== null && noReplyOn(date.askedOn) <= today;
}

/** The outcome as the requester sees it: the stored one, with waiting shown as no_reply after the wait. */
export function displayOutcome(date: OutcomeState, today: CalendarDay): DisplayOutcome | null {
  if (date.outcome === null) return null;
  return isNoReply(date, today) ? "no_reply" : date.outcome;
}

/**
 * Whether the app offers a feedback link for the date now. A date with a link never gets another,
 * whatever that link's status. A waiting date that isn't due yet says the day the offer opens. Once
 * open, an offer has no deadline: only changing the outcome closes it.
 */
export function computeLinkOffer(date: OutcomeState, today: CalendarDay, hasLink: boolean): LinkOffer {
  if (hasLink) return noOffer();
  switch (date.outcome) {
    case "no":
      return openOffer("outcome_no", "after_no");
    case "ended":
      return openOffer("outcome_ended", "after_ended");
    case "waiting":
      return waitingOffer(date.askedOn, today);
    default:
      // yes, i_ended ("I ended it"), not_asked and no outcome yet: nothing to send.
      return noOffer();
  }
}

/** The templates allowed for an open offer; none while the offer is closed. */
export function allowedTemplates(offer: LinkOffer): readonly TemplateId[] {
  return offer.available && offer.reason !== null ? TEMPLATES_BY_REASON[offer.reason] : [];
}

function waitingOffer(askedOn: CalendarDay | null, today: CalendarDay): LinkOffer {
  // The database requires asked_on while waiting; without it there's no day to count from.
  if (askedOn === null) return noOffer();
  if (isNoReply({ outcome: "waiting", askedOn }, today)) return openOffer("no_reply", "after_silence");
  return { available: false, reason: null, availableOn: noReplyOn(askedOn), suggestedTemplateId: "after_silence" };
}

function openOffer(reason: LinkOfferReason, suggestedTemplateId: TemplateId): LinkOffer {
  return { available: true, reason, availableOn: null, suggestedTemplateId };
}

function noOffer(): LinkOffer {
  return { available: false, reason: null, availableOn: null, suggestedTemplateId: null };
}
