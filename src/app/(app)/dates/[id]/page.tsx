import { Card, PageShell } from "@/components/ui";
import type { DateSummary, StatsResponse } from "@/lib/contracts";
import { MET_VIA_LABELS } from "@/lib/domain";
import type { UserRow } from "@/server/auth";
import { getAppContext } from "@/server/context";
import { DATE_MAX_AGE_DAYS, getDate, LABEL_MAX_CHARS } from "@/server/dates/service";
import { getStats } from "@/server/dates/stats";
import { today as requesterToday } from "@/server/dates/today";
import { addDaysToDay } from "@/server/reports/periods";
import { requirePageRequester } from "../../../_lib/session";
import { formatDay, formatWeekday } from "../_lib/format";
import { orNotFound } from "../_lib/or-not-found";
import { DeleteDate } from "./_components/DeleteDate";
import { DetailsEditor } from "./_components/DetailsEditor";
import { LinkOffer } from "./_components/LinkOffer";
import { LinkOnFile } from "./_components/LinkOnFile";
import { OutcomeEditor } from "./_components/OutcomeEditor";

/**
 * Everything about one date: how the ask went, the link offer or the link's status, the details,
 * and deleting it. Another requester's date, or an unknown id, is the 404 page.
 */
export default async function DatePage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageRequester();
  const { id } = await params;
  const ctx = await getAppContext();
  const date = await orNotFound(getDate(ctx, user, id));
  const stats = await getStats(ctx, user);
  const today = requesterToday(ctx, user);

  return (
    <PageShell back={{ href: "/dashboard", label: "Dashboard" }}>
      <header className="mb-6">
        <h1 className="text-2xl font-semibold tracking-tight [overflow-wrap:anywhere]">{date.label}</h1>
        <p className="mt-1 text-muted">
          {formatDay(date.dateOfDate, today)}
          <span aria-hidden> · </span>
          <span className="sr-only">, met through </span>
          {MET_VIA_LABELS[date.metVia]}
        </p>
      </header>
      <div className="flex flex-col gap-4">
        <OutcomeEditor
          dateId={date.id}
          outcome={date.outcome}
          displayOutcome={date.displayOutcome}
          askedOn={date.askedOn}
          dateOfDate={date.dateOfDate}
          today={today}
          hasLink={date.link !== null}
        />
        <Card id="feedback-link" className="scroll-mt-4">
          <LinkSection date={date} user={user} stats={stats} />
        </Card>
        <DetailsEditor
          dateId={date.id}
          label={date.label}
          dateOfDate={date.dateOfDate}
          metVia={date.metVia}
          hasLink={date.link !== null}
          today={today}
          earliest={addDaysToDay(today, -DATE_MAX_AGE_DAYS)}
          labelMax={LABEL_MAX_CHARS}
        />
        <DeleteDate dateId={date.id} hasLink={date.link !== null} />
      </div>
    </PageShell>
  );
}

/** The link's status once made; otherwise the open offer, the day it opens, or why there's none. */
function LinkSection({ date, user, stats }: { date: DateSummary; user: UserRow; stats: StatsResponse }) {
  if (date.link) return <LinkOnFile dateId={date.id} status={date.link.status} />;

  const offer = date.linkOffer;
  if (offer.available && user.status !== "active") {
    return <NoLink text="Your account can't send feedback links right now." />;
  }
  if (offer.available) {
    return (
      <LinkOffer
        dateId={date.id}
        suggestedTemplateId={offer.suggestedTemplateId}
        atCap={stats.links.used >= stats.links.limit}
        linkLimit={stats.links.limit}
        linkWindowDays={stats.links.windowDays}
        timeZone={user.timeZone}
      />
    );
  }
  if (offer.availableOn) {
    return (
      <NoLink
        text={`We'll offer a link on ${formatWeekday(offer.availableOn)}, if there's still no reply. If they reply first, change how the ask went.`}
      />
    );
  }
  return <NoLink text={noLinkReason(date.outcome)} />;
}

function NoLink({ text }: { text: string }) {
  return (
    <div className="flex flex-col gap-1">
      <h2 className="text-lg font-semibold">Feedback link</h2>
      <p className="text-muted">{text}</p>
    </div>
  );
}

function noLinkReason(outcome: DateSummary["outcome"]): string {
  switch (outcome) {
    case null:
      return "Once you've asked for a second date, log how it went. After a no, a week with no reply, or when they end it, we'll offer a link.";
    case "yes":
      return "They said yes, so there's nothing to send. If it ends later, change how it went to who ended it.";
    case "i_ended":
      return "You ended it, so there's no link: asking someone you left for feedback can read as self-serving.";
    case "not_asked":
      return "You didn't ask, so there's no link, and this date is left out of your yes rate.";
    default:
      return "There's no link to send for this date.";
  }
}
