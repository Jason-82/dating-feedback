import type { Pronoun, ResponderContext, TemplateId } from "./domain";

/**
 * Fixed product copy from the spec, in one place so the UI, the server and the tests agree.
 * Text marked DRAFT is not from Jason's spec text and needs their sign-off before the beta.
 * Keep this file free of server-only imports.
 */

// ---------------------------------------------------------------------------
// Message templates (spec: Requester: send the feedback link)
// ---------------------------------------------------------------------------

export interface MessageTemplate {
  id: TemplateId;
  title: string;
  /** "[link]" is replaced with the feedback link. */
  text: string;
  draft?: boolean;
}

export const MESSAGE_TEMPLATES: Record<Exclude<TemplateId, "link_only">, MessageTemplate> = {
  after_no: {
    id: "after_no",
    title: "After a no",
    text: "Totally fair, thanks for telling me. If you're ever up for it, here's an anonymous 3-minute feedback link. No reply needed: [link]",
  },
  after_silence: {
    id: "after_silence",
    title: "After a week of silence",
    text: "Guessing it's not a match, no hard feelings. If you'd be up for it, this is anonymous and takes 3 minutes: [link]. Either way, take care.",
  },
  after_ended: {
    id: "after_ended",
    title: "After it ended",
    text: "Thanks for the time we spent together. If you're up for it, here's an anonymous 3-minute feedback link. No reply needed: [link]",
    draft: true,
  },
};

export function fillTemplate(template: MessageTemplate, link: string): string {
  return template.text.replace("[link]", link);
}

// ---------------------------------------------------------------------------
// Responder pages (spec: Responder: landing, quick option, interview)
// ---------------------------------------------------------------------------

/** Bump when the consent text below changes; the version is stored with each responder session. */
export const CONSENT_VERSION = "responder-consent-v1";

export function landingHeadline(firstName: string, dateLabel: string, context: ResponderContext): string {
  return context === "ended_after_dates"
    ? `${firstName} asked for anonymous feedback on your dates.`
    : `${firstName} asked for anonymous feedback on your date on ${dateLabel}.`;
}

/** The three "who can see what" bullets (spec: Responder: landing). */
export function consentBullets(firstName: string): string[] {
  return [
    `${firstName} never sees your words, only themes at least 2 people raised, pooled with other people's answers.`,
    `${firstName} can't see whether you opened this or answered.`,
    `If you tap "This wasn't me" or "Don't contact me about this", ${firstName} sees that on this date.`,
  ];
}

/** Shown under the bullets. DRAFT wording. */
export const DATA_NOTE =
  "We don't collect your name, number, email or location. No one reads your chat unless it raises a safety concern, and chats are deleted after 14 days.";

/** Confirmation before Stop (spec: Responder: landing). */
export function stopConfirmation(firstName: string): string {
  return `${firstName} will see that you asked not to be contacted. Anything you already sent stays anonymous and pooled.`;
}

/** Confirmation before "This wasn't me". DRAFT wording. */
export function wrongPersonConfirmation(firstName: string): string {
  return `${firstName} will see that this link reached the wrong person, and anything you sent here is deleted.`;
}

/** Banner on the responder pages when the link's owner opens their own link (preview mode; nothing is saved). DRAFT wording. */
export const OWNER_PREVIEW_BANNER =
  "This is your own feedback link, so you're seeing a preview. Nothing you tap here is saved, and it doesn't use up the link.";

export const AGE_CONFIRMATION = "I'm 18 or older";

export const CHOICE_QUICK = { title: "Quick", subtitle: "Tap a few options (about 30 seconds)" };
export const CHOICE_CHAT = { title: "Chat", subtitle: "An AI asks a few questions (about 3 minutes)" };

export const QUICK_QUESTIONS = {
  worked: "What worked?",
  didntWork: "What didn't work for you?",
  when: "When did it stop feeling like a match?",
} as const;

export const QUICK_THANKS_INTERVIEW_OFFER = "Got 3 more minutes? An AI can ask a few questions.";

/** Phase 3 offer on the thank-you screen (spec: Responder: interview). Not shown in the MVP. */
export const THANK_YOU_REFERRAL_OFFER = "Want honest feedback on your own dates? Your first 3 feedback links are free.";
export const THANK_YOU = "Thank you. That's really helpful.";

/** Spec: shown next to pace and pressure taps in the quick option; links to the safety form. */
export const QUICK_SAFETY_NUDGE = "Did anything make you feel unsafe or pressured? You can tell our safety team privately.";
/** The quick-option codes that show QUICK_SAFETY_NUDGE when tapped. */
export const QUICK_SAFETY_NUDGE_CODES = ["pace.too_fast", "interest.too_intense", "followup.too_much"] as const;

/** Plain group names for the quick option's "What didn't work for you?" tiles (spec: Responder: quick option). */
export const QUICK_GROUP_LABELS = {
  conversation: "Conversation",
  energy: "Energy and confidence",
  presentation: "Looks and style",
  planning: "Planning",
  pace: "Romantic pace",
  interest: "Interest in me",
  followup: "Texting after",
  fit: "Fit",
} as const;

export const EXPIRED_PAGE_TEXT = "This link has expired. Thanks anyway, there's nothing you need to do.";
export const CLOSED_PAGE_TEXT = "This link is closed. Thanks anyway, there's nothing you need to do.";

/** Spec: Edge cases > Under 18 (resource for Jason to confirm). */
export const UNDER_18_MESSAGE =
  "This is for adults only, so we've deleted your answers. If something about this date worried you, you can tell our safety team, or call Childhelp at 1-800-422-4453.";

export function safetyLinkSubtext(firstName: string): string {
  return `Goes to our safety team, not to ${firstName}.`;
}

export const CLOSE_WRONG_PERSON = "This wasn't me";
export const CLOSE_STOP = "Don't contact me about this";
export const REPORT_SAFETY = "Report a safety concern";

// ---------------------------------------------------------------------------
// AI interviewer fixed copy (spec: AI interviewer > Fixed copy)
// ---------------------------------------------------------------------------

/** Spec fixed copy; "your date" becomes "your dates" for a date marked "It ended". */
export function interviewOpening(firstName: string, context: ResponderContext = "single_date"): string {
  const what = context === "ended_after_dates" ? "your dates" : "your date";
  return `Hi, I'm an AI. I'll ask a few short questions about ${what} with ${firstName}. ${firstName} will never see your words, only themes pooled with other people's answers. No one reads this chat unless it raises a safety concern. Type 'done' anytime to stop.`;
}

export function interviewClosing(firstName: string): string {
  return `Thanks, that's really helpful. ${firstName} will only ever see themes pooled with other people's answers.`;
}

/** DRAFT: shown when a safety disclosure ends the interview (spec: stop, thank them, show the safety form). */
export const INTERVIEW_SAFETY_MESSAGE =
  "Thank you for telling us. We'll stop the questions here. If you'd like, you can tell our safety team more below. What you write goes only to them, never to the person you went out with.";

/** Spec: "Call or text 988 (Suicide & Crisis Lifeline)". The rest of the wording is DRAFT. */
export const INTERVIEW_SELF_HARM_MESSAGE =
  "Thank you for sharing that. If you're thinking about harming yourself, please call or text 988 (Suicide & Crisis Lifeline). It's free, confidential and available 24/7. We'll end the chat here.";


export function pronounSubject(pronoun: Pronoun): string {
  return pronoun;
}

// ---------------------------------------------------------------------------
// Requester-facing copy (spec: Requester: setup, send the feedback link, results). DRAFT wording
// except where quoted from the spec.
// ---------------------------------------------------------------------------

export const EXPLAINER_POINTS = [
  "Ask for second dates yourself, the normal way. The app never asks for you.",
  "Log each date and how it went. After a no, a week with no reply, or when they end it, we'll give you an anonymous feedback link to send.",
  "Send it once. If they don't answer, that's an answer too.",
  "They can tap a few options or chat with an AI for 3 minutes. You never see their words or whether they answered.",
  "Once 3 or more people have answered, you get a monthly report of themes that at least 2 people raised.",
];

/** Spec: on the link-ready screen. */
export const SEND_ONCE_GUIDANCE =
  "This is for after a no, or after a week with no reply. Send it once. If they don't answer, that's an answer too. Please don't follow up about it.";

/** Spec: a stopped link on the dashboard. */
export const STOPPED_STATUS_NOTE = "Stopped: they'd rather not be contacted about this. Please don't message them about it.";

/** Spec: next-report line on the dashboard (no running count). */
export function nextReportLine(nextReleaseLabel: string): string {
  return `Your next report comes on ${nextReleaseLabel} if enough people have answered by then.`;
}

/** Spec: under every report's title. */
export function reportContextLine(yesRatePercent: number | null): string {
  const base = "These come from dates that didn't go further, so they lean toward what didn't work.";
  return yesRatePercent === null
    ? base
    : `${base} Across all your logged dates, your yes rate is ${yesRatePercent}% (last 90 days).`;
}

/** Spec: under a report's Fit section. */
export const FIT_NOTE = "Fit is about the match, not something to fix.";

// ---------------------------------------------------------------------------
// The test environment (APP_ENV=staging only)
// ---------------------------------------------------------------------------

/**
 * The banner on every page of the test environment, the same on every device. Its second sentence
 * is there because the responder's own copy (DATA_NOTE, the interview's opening) stays word for word
 * production's, so test chats are what production's would be, and here it isn't true that no one
 * reads a chat: the AI testing tools show staff every one.
 */
export const TEST_ENVIRONMENT_BANNER =
  "Test environment: don't send these links to real people. The test team reads every chat here and may keep some as test cases.";
