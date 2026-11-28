import type { ReactNode } from "react";
import { Card } from "@/components/ui";
import type { OutboxEmail } from "@/server/email/outbox";
import { formatDateTime } from "../../_components/format";

/**
 * The emails the test environment kept instead of sending, newest first. Links to this app in them
 * (sign-in links, a date, a report) can be opened from here; nothing else is a link.
 */
export function Outbox({ emails, appUrl, pageSize }: { emails: OutboxEmail[]; appUrl: string; pageSize: number }) {
  if (emails.length === 0) {
    return <p className="text-muted">No emails yet. Sign-in links, reminders, report notices and moderation notices land here.</p>;
  }
  return (
    <div className="flex flex-col gap-3">
      {emails.length === pageSize ? <p className="text-sm text-muted">The newest {pageSize} emails.</p> : null}
      <ul className="flex flex-col gap-3">
        {emails.map((email) => (
          <li key={email.id}>
            <Card className="flex flex-col gap-2">
              <p className="font-medium">{email.subject}</p>
              <p className="text-sm text-muted break-all">
                To {email.to} · {formatDateTime(email.sentAt)}
              </p>
              <p className="whitespace-pre-wrap break-words text-sm">{withAppLinks(email.text, appUrl)}</p>
            </Card>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The text, with every URL into this app made a link (opened in a new tab, so the panel stays). */
function withAppLinks(text: string, appUrl: string): ReactNode[] {
  return text.split(/(https?:\/\/\S+)/).map((part, index) =>
    isAppLink(part, appUrl) ? (
      <a key={index} href={part} target="_blank" rel="noreferrer" className="break-all text-accent underline underline-offset-2">
        {part}
      </a>
    ) : (
      part
    ),
  );
}

function isAppLink(part: string, appUrl: string): boolean {
  return part === appUrl || part.startsWith(`${appUrl}/`) || part.startsWith(`${appUrl}#`);
}
