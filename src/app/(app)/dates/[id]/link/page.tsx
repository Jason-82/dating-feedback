import { redirect } from "next/navigation";
import { PageShell } from "@/components/ui";
import type { DateSummary } from "@/lib/contracts";
import type { ResponderContext } from "@/lib/domain";
import { getAppContext } from "@/server/context";
import { getDate } from "@/server/dates/service";
import { requirePageRequester } from "../../../../_lib/session";
import { dayOfInstant, formatWeekday } from "../../_lib/format";
import { orNotFound } from "../../_lib/or-not-found";
import { LinkReadyScreen } from "./_components/LinkReadyScreen";

/**
 * The link-ready screen, reached right after making the link. The server never has the raw link
 * again (it keeps a hash), so the page brings only what it knows: the status, the template, the
 * expiry. The link itself comes from this browser's storage.
 */
export default async function LinkReadyPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageRequester();
  const { id } = await params;
  const ctx = await getAppContext();
  const date = await orNotFound(getDate(ctx, user, id));
  if (!date.link) redirect(`/dates/${date.id}`);

  return (
    <PageShell title="Your feedback link" back={{ href: `/dates/${date.id}`, label: "The date" }}>
      <LinkReadyScreen
        dateId={date.id}
        status={date.link.status}
        templateId={date.link.templateId}
        expiresLabel={formatWeekday(dayOfInstant(date.link.expiresAt, user.timeZone))}
        fallbackContext={contextGuess(date)}
      />
    </PageShell>
  );
}

/**
 * The context the link was made for, when this browser has no copy to say. DateSummary doesn't
 * carry it, so this is read from what does: the ending template, or a current outcome of "They ended it".
 */
function contextGuess(date: DateSummary): ResponderContext {
  return date.link?.templateId === "after_ended" || date.outcome === "ended" ? "ended_after_dates" : "single_date";
}
