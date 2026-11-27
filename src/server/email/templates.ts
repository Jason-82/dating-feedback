import type { EmailMessage } from "./types";

/**
 * Requester and staff email templates (spec: Notifications). Plain text, short, no tracking pixels.
 * Emails never include a date label, report content or anything a responder sent.
 */

export function magicLinkEmail(input: { to: string; url: string; appName: string; minutesValid: number }): EmailMessage {
  return {
    to: input.to,
    tag: "magic_link",
    subject: `Your sign-in link for ${input.appName}`,
    text: [
      `Tap this link to sign in to ${input.appName}:`,
      "",
      input.url,
      "",
      `It works once and expires in ${input.minutesValid} minutes. If you didn't ask for it, you can ignore this email.`,
    ].join("\n"),
  };
}

export function staffMagicLinkEmail(input: { to: string; url: string; appName: string; minutesValid: number }): EmailMessage {
  return {
    to: input.to,
    tag: "staff_magic_link",
    subject: `${input.appName} staff sign-in`,
    text: [
      "Sign-in link for the moderation console:",
      "",
      input.url,
      "",
      `It works once and expires in ${input.minutesValid} minutes. If you didn't ask for it, tell the team.`,
    ].join("\n"),
  };
}

/**
 * Spec: once, 7 days after the day the requester asked, if the date is still "No reply yet".
 * Never includes the private date label (it usually holds the other person's name): emails pass
 * through the email provider and show on lock screens. The date of the date identifies it instead.
 */
export function noReplyReminderEmail(input: { to: string; dateLabel: string; dateUrl: string; appName: string }): EmailMessage {
  return {
    to: input.to,
    tag: "no_reply_reminder",
    subject: "Still no reply?",
    text: [
      `It's been a week since you asked about a second date (your date on ${input.dateLabel}). If you'd like, you can send one closing message with a feedback link from the app. Send it once; no reply is an answer too.`,
      "",
      input.dateUrl,
      "",
      "If they did reply, you can update the date in the app.",
    ].join("\n"),
  };
}

/** Spec: on release day. The email never includes report content. */
export function reportReadyEmail(input: { to: string; monthName: string; reportUrl: string; appName: string }): EmailMessage {
  return {
    to: input.to,
    tag: "report_ready",
    subject: `Your ${input.monthName} report is ready`,
    text: [
      `Your ${input.monthName} report from ${input.appName} is ready. It shows themes that at least two people raised, never anyone's words.`,
      "",
      input.reportUrl,
    ].join("\n"),
  };
}

/**
 * Moderation notices never name a date or link, or say when a report came in: with only a few links
 * out, either could point at the person who filed a safety report (spec: Edge cases > Safety report).
 * Warnings are sent on the next 1st rather than right after a review, for the same reason.
 */
export function moderationNoticeEmail(input: {
  to: string;
  action: "warn" | "suspend" | "unsuspend" | "ban";
  appName: string;
}): EmailMessage {
  const lines: Record<typeof input.action, string> = {
    warn: `We've reviewed activity on your ${input.appName} account and are sending a warning. Feedback links must only go to people you dated, and only once.`,
    suspend: `Your ${input.appName} account is suspended following a review of reports about the account. You can still sign in, but you can't send feedback links.`,
    unsuspend: `Your ${input.appName} account is no longer suspended.`,
    ban: `Your ${input.appName} account has been closed for breaking our rules.`,
  };
  return {
    to: input.to,
    tag: "moderation",
    subject: `About your ${input.appName} account`,
    text: lines[input.action],
  };
}

export function accountDeletedEmail(input: { to: string; appName: string }): EmailMessage {
  return {
    to: input.to,
    tag: "account",
    subject: `Your ${input.appName} account was deleted`,
    text: `Your ${input.appName} account and its data have been deleted. Backups that still hold it are rotated out within 35 days.`,
  };
}
