/**
 * Requester-only email (spec: Notifications). Responders are never contacted by the app.
 * Message bodies may contain the requester's own private date label; providers must not log bodies.
 */
export type EmailTag = "magic_link" | "staff_magic_link" | "no_reply_reminder" | "report_ready" | "moderation" | "account";

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  tag: EmailTag;
}

export interface EmailSender {
  send(message: EmailMessage): Promise<{ id: string }>;
}
