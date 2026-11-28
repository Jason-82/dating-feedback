"use client";

import { useEffect } from "react";
import { LinkButton, Notice } from "@/components/ui";
import type { LinkStatus as LinkStatusValue, ResponderContext, TemplateId } from "@/lib/domain";
import { LinkStatus } from "../../../_components/badges";
import { LinkReady } from "../../../_components/LinkReady";
import { forgetExpiredLinks, forgetLink, isHandOff, keepLink, useStoredLink } from "../../../_lib/link-storage";

/**
 * The link-ready screen. The raw link reaches it only from this browser: handed over by the date
 * page through sessionStorage right after the link was made, then kept in localStorage so "Copy
 * link again" works while it's live. Opened anywhere else, the screen explains that the link was
 * shown once and can be copied again only from the browser that made it.
 */
export function LinkReadyScreen({
  dateId,
  status,
  templateId,
  expiresLabel,
  fallbackContext,
}: {
  dateId: string;
  status: LinkStatusValue;
  templateId: TemplateId;
  expiresLabel: string;
  /** For the preview link when this browser has no copy (and so doesn't know the link's context). */
  fallbackContext: ResponderContext;
}) {
  const stored = useStoredLink(dateId);

  useEffect(() => {
    if (status !== "live") {
      forgetLink(dateId);
    } else if (stored && isHandOff(dateId)) {
      keepLink(dateId, stored);
    }
    forgetExpiredLinks();
  }, [dateId, status, stored]);

  if (stored === undefined) {
    return <p className="text-muted" aria-busy="true">Loading your link…</p>;
  }

  if (status !== "live") {
    return (
      <div className="flex flex-col gap-4">
        <p>This link can&apos;t be sent any more.</p>
        <LinkStatus status={status} label="Status" />
        <LinkButton href={`/dates/${dateId}`} variant="secondary" className="self-start">
          Back to the date
        </LinkButton>
      </div>
    );
  }

  if (stored) {
    return <LinkReady url={stored.url} templateId={templateId} expiresLabel={expiresLabel} context={stored.context} dateId={dateId} />;
  }

  return (
    <div className="flex flex-col gap-4">
      <Notice title="Your link was shown once, when you made it">
        We keep only a scrambled copy, so nobody can read it back from our side. It can be copied again only from the
        browser that made it, while it&apos;s live.
      </Notice>
      <p className="text-sm text-muted">The link works until {expiresLabel}.</p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <LinkButton href={`/r/preview?context=${fallbackContext}`} variant="secondary" full>
          Preview what they&apos;ll see
        </LinkButton>
        <LinkButton href={`/dates/${dateId}`} variant="ghost" full>
          Back to the date
        </LinkButton>
      </div>
    </div>
  );
}
