import type { EmailSender } from "./types";

/**
 * Production sender: Resend's HTTP API (https://resend.com/docs/api-reference/emails/send-email).
 * The body is never logged. A failed send throws so the job queue retries it.
 */
export function createResendEmailSender(options: { apiKey: string; from: string; fetchImpl?: typeof fetch }): EmailSender {
  const doFetch = options.fetchImpl ?? fetch;
  return {
    async send(message) {
      const response = await doFetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: options.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          ...(message.html ? { html: message.html } : {}),
          tags: [{ name: "kind", value: message.tag }],
        }),
      });
      if (!response.ok) {
        throw new Error(`Email provider returned HTTP ${response.status}`);
      }
      const data = (await response.json().catch(() => ({}))) as { id?: string };
      return { id: data.id ?? "unknown" };
    },
  };
}
