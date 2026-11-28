"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button, LinkButton, Notice } from "@/components/ui";
import { api, ApiError } from "@/lib/api-client";
import type { CreateLinkResponse } from "@/lib/contracts";
import { MESSAGE_TEMPLATES } from "@/lib/copy";
import { LINK_TTL_DAYS, type TemplateId } from "@/lib/domain";
import { ChoiceList } from "../../_components/ChoiceList";
import { LinkReady } from "../../_components/LinkReady";
import { dayOfInstant, formatWeekday } from "../../_lib/format";
import { handOffNewLink, useStoredLink, type StoredLink } from "../../_lib/link-storage";

type Choice = "message" | "link_only";
type SuggestedTemplate = Exclude<TemplateId, "link_only">;

/**
 * The open link offer (spec: Requester: send the feedback link, step 1): the suggested message, with
 * "Link only" one tap away, and "Get feedback link", which records the chosen template and makes the
 * date's one link. The raw link comes back only in that response: it goes to the link-ready page
 * through sessionStorage (or, if this tab can't store it, the link-ready content shows right here).
 */
export function LinkOffer({
  dateId,
  suggestedTemplateId,
  atCap,
  linkLimit,
  linkWindowDays,
  timeZone,
}: {
  dateId: string;
  suggestedTemplateId: TemplateId | null;
  atCap: boolean;
  linkLimit: number;
  linkWindowDays: number;
  timeZone: string;
}) {
  const router = useRouter();
  const suggested: SuggestedTemplate | null =
    suggestedTemplateId && suggestedTemplateId !== "link_only" ? suggestedTemplateId : null;
  const [choice, setChoice] = useState<Choice>(suggested ? "message" : "link_only");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shownHere, setShownHere] = useState<{ link: StoredLink; templateId: TemplateId } | null>(null);
  const stored = useStoredLink(dateId);
  // This browser already made the link (e.g. Back after making it), so this page is out of date.
  // Not while this component is making it: then it is on its way to the link-ready page.
  const madeHere = stored != null && !pending && shownHere === null;

  useEffect(() => {
    if (madeHere) router.refresh();
  }, [madeHere, router]);

  function describe(caught: unknown): string {
    if (!(caught instanceof ApiError)) return "Something went wrong. Please try again.";
    const availableOn = typeof caught.details.availableOn === "string" ? caught.details.availableOn : null;
    if (caught.code === "limit_reached" && availableOn) {
      return `You've used all ${linkLimit} feedback links for the last ${linkWindowDays} days. You can make the next one on ${formatWeekday(availableOn)}.`;
    }
    if (caught.code === "not_allowed_yet" && availableOn) {
      return `The feedback link opens on ${formatWeekday(availableOn)}, if there's still no reply.`;
    }
    return caught.message;
  }

  async function makeLink() {
    const templateId: TemplateId = choice === "message" && suggested ? suggested : "link_only";
    setPending(true);
    setError(null);
    try {
      const made = await api<CreateLinkResponse>(`/api/dates/${dateId}/request`, { body: { templateId } });
      const link: StoredLink = {
        url: made.link.url,
        expiresAt: made.link.expiresAt,
        context: made.date.outcome === "ended" ? "ended_after_dates" : "single_date",
      };
      if (handOffNewLink(dateId, link)) {
        router.push(`/dates/${dateId}/link`);
        return;
      }
      // This tab can't store it: show it now, since it can't be shown again.
      setShownHere({ link, templateId });
      setPending(false);
    } catch (caught) {
      setPending(false);
      setError(describe(caught));
      if (caught instanceof ApiError && (caught.code === "conflict" || caught.code === "not_allowed_yet")) router.refresh();
    }
  }

  if (shownHere) {
    return (
      <div className="flex flex-col gap-4">
        <h2 className="text-lg font-semibold">Your feedback link is ready</h2>
        <Notice tone="warning">
          This browser can&apos;t keep a copy, so this is the only time the link is shown. Copy it before you leave this page.
        </Notice>
        <LinkReady
          url={shownHere.link.url}
          templateId={shownHere.templateId}
          expiresLabel={formatWeekday(dayOfInstant(shownHere.link.expiresAt, timeZone))}
          context={shownHere.link.context}
          dateId={dateId}
        />
      </div>
    );
  }

  if (madeHere) {
    return (
      <div className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold">Feedback link</h2>
        <p>You made the link for this date.</p>
        <LinkButton href={`/dates/${dateId}/link`} variant="secondary" className="self-start">
          Show it again
        </LinkButton>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h2 className="text-lg font-semibold">Feedback link</h2>
        <p className="mt-1 text-sm text-muted">Send it yourself, from your own phone. Here&apos;s a message you can use:</p>
      </div>
      {suggested ? <MessagePreview text={MESSAGE_TEMPLATES[suggested].text} /> : null}
      <ChoiceList<Choice>
        name="template"
        legend="How do you want to send it?"
        choices={[
          ...(suggested
            ? [{ value: "message" as const, label: "Use this message", hint: "Your link goes where it says [link]." }]
            : []),
          { value: "link_only", label: "Link only", hint: "Write your own message and paste the link in." },
        ]}
        value={choice}
        onChange={setChoice}
        disabled={pending}
      />
      {atCap ? (
        <Notice tone="warning">
          You&apos;ve used all {linkLimit} feedback links for the last {linkWindowDays} days. Each one frees up{" "}
          {linkWindowDays} days after it was made.
        </Notice>
      ) : null}
      <div>
        <div aria-live="polite">
          {error ? (
            <Notice tone="error" className="mb-3">
              {error}
            </Notice>
          ) : null}
        </div>
        <Button size="lg" full loading={pending} onClick={() => void makeLink()}>
          Get feedback link
        </Button>
      </div>
      <p className="text-sm text-muted">
        You get one link for this date, and it works for {LINK_TTL_DAYS} days. It can&apos;t be made again.
      </p>
    </div>
  );
}

/** The suggested message, with the spot where the link goes shown as a placeholder. */
function MessagePreview({ text }: { text: string }) {
  const [before, ...rest] = text.split("[link]");
  return (
    <blockquote className="rounded-xl bg-surface-2 px-4 py-3">
      {before}
      {rest.length > 0 ? (
        <>
          <span className="rounded-md bg-accent-soft px-1.5 py-0.5 font-medium">[link]</span>
          {rest.join("[link]")}
        </>
      ) : null}
    </blockquote>
  );
}
