"use client";

import { useState } from "react";
import { Button, Card, LinkButton, Notice } from "@/components/ui";
import { fillTemplate, MESSAGE_TEMPLATES, SEND_ONCE_GUIDANCE } from "@/lib/copy";
import type { ResponderContext, TemplateId } from "@/lib/domain";
import { copyText, shareText, useCanShare } from "../_lib/clipboard";

/**
 * The link-ready screen's content (spec: Requester: send the feedback link, step 2): the message
 * with the link (or the bare link for "Link only"), copy and share, the send-once guidance, the
 * expiry day and the responder preview. The app never sends anything itself: the requester sends
 * it from their own phone.
 */
export function LinkReady({
  url,
  templateId,
  expiresLabel,
  context,
  dateId,
}: {
  url: string;
  templateId: TemplateId;
  /** The last day the link works, already formatted ("Saturday, December 5"). */
  expiresLabel: string;
  context: ResponderContext;
  dateId: string;
}) {
  const canShare = useCanShare();
  const [status, setStatus] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const message = templateId === "link_only" ? url : fillTemplate(MESSAGE_TEMPLATES[templateId], url);

  async function copy(text: string, what: string) {
    const ok = await copyText(text);
    setStatus(
      ok
        ? { tone: "success", text: `${what} copied. Paste it into your message to them.` }
        : { tone: "error", text: "Couldn't copy. Press and hold the text above to copy it." },
    );
  }

  async function share() {
    const ok = await shareText(templateId === "link_only" ? { url } : { text: message });
    if (!ok) setStatus({ tone: "error", text: "Couldn't open sharing. Copy it instead." });
  }

  return (
    <div className="flex flex-col gap-5">
      <Card className="flex flex-col gap-2">
        <h2 className="text-sm font-medium text-muted">{templateId === "link_only" ? "Your link" : "Your message"}</h2>
        <p className="select-all whitespace-pre-wrap text-base [overflow-wrap:anywhere]">{message}</p>
      </Card>

      <div>
        <div className="flex flex-col gap-2">
          {templateId !== "link_only" ? (
            <Button size="lg" full onClick={() => void copy(message, "Message")}>
              Copy message
            </Button>
          ) : null}
          <Button size="lg" full variant={templateId === "link_only" ? "primary" : "secondary"} onClick={() => void copy(url, "Link")}>
            Copy link
          </Button>
          {canShare ? (
            <Button size="lg" full variant="secondary" onClick={() => void share()}>
              Share
            </Button>
          ) : null}
        </div>
        <div aria-live="polite">
          {status ? (
            <Notice tone={status.tone} className="mt-3">
              {status.text}
            </Notice>
          ) : null}
        </div>
      </div>

      <Notice tone="warning">{SEND_ONCE_GUIDANCE}</Notice>
      <p className="text-sm text-muted">This link works until {expiresLabel}. You get one link for this date.</p>

      <div className="flex flex-col gap-2 sm:flex-row">
        <LinkButton href={`/r/preview?context=${context}`} variant="secondary" full>
          Preview what they&apos;ll see
        </LinkButton>
        <LinkButton href={`/dates/${dateId}`} variant="ghost" full>
          Done
        </LinkButton>
      </div>
    </div>
  );
}
