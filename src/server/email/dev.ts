import { randomUUID } from "node:crypto";
import type { EmailMessage, EmailSender } from "./types";

/**
 * Development sender: prints the email to the server console so you can click magic links locally.
 * Never used in production (config refuses it).
 */
export function createConsoleEmailSender(): EmailSender {
  return {
    async send(message) {
      const id = randomUUID();
      const bar = "-".repeat(60);
      console.log(`\n${bar}\n[dev email] to: ${message.to}\nsubject: ${message.subject}\n\n${message.text}\n${bar}\n`);
      return { id };
    },
  };
}

/** Test sender: keeps every message in memory. */
export function createMemoryEmailSender(): EmailSender & { sent: (EmailMessage & { id: string })[]; clear(): void } {
  const sent: (EmailMessage & { id: string })[] = [];
  return {
    sent,
    clear() {
      sent.length = 0;
    },
    async send(message) {
      const id = randomUUID();
      sent.push({ ...message, id });
      return { id };
    },
  };
}
