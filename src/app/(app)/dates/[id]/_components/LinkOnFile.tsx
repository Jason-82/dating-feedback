"use client";

import { useEffect, useState } from "react";
import { Button, LinkButton } from "@/components/ui";
import type { LinkStatus as LinkStatusValue } from "@/lib/domain";
import { LinkStatus } from "../../_components/badges";
import { copyText } from "../../_lib/clipboard";
import { forgetExpiredLinks, forgetLink, useStoredLink } from "../../_lib/link-storage";

/**
 * A date's link once it is made: its status and nothing else about it (CLAUDE.md invariant 2),
 * plus "Copy link again" while it's live and this browser still has the copy it kept.
 */
export function LinkOnFile({ dateId, status }: { dateId: string; status: LinkStatusValue }) {
  const stored = useStoredLink(dateId);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    // A link that is no longer live can't be sent again, so this browser stops keeping it.
    if (status !== "live") forgetLink(dateId);
    forgetExpiredLinks();
  }, [dateId, status]);

  async function copyAgain(url: string) {
    setCopied((await copyText(url)) ? "Link copied." : "Couldn't copy. Open the link screen to copy it from there.");
  }

  return (
    <div className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold">Feedback link</h2>
      <LinkStatus status={status} label="Status" />
      {status === "live" && stored ? (
        <div>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => void copyAgain(stored.url)}>
              Copy link again
            </Button>
            <LinkButton href={`/dates/${dateId}/link`} variant="ghost">
              Show the message
            </LinkButton>
          </div>
          <p aria-live="polite" className="text-sm text-muted [&:not(:empty)]:mt-2">
            {copied}
          </p>
        </div>
      ) : null}
      {status === "live" && stored === null ? (
        <p className="text-sm text-muted">The link can be copied again only from the browser that made it.</p>
      ) : null}
    </div>
  );
}
