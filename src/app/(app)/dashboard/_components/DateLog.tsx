import Link from "next/link";
import { Card, LinkButton } from "@/components/ui";
import type { DateSummary } from "@/lib/contracts";
import { MET_VIA_LABELS } from "@/lib/domain";
import { Badge, LinkStatus, outcomeText } from "../../dates/_components/badges";
import { formatDay } from "../../dates/_lib/format";

/**
 * The date log, newest first. Each row has the requester's own record (label, date, how they met,
 * outcome) and, for a link, only its status. Never anything about whether it was opened or answered.
 */
export function DateLog({ dates, today, canSendLinks }: { dates: DateSummary[]; today: string; canSendLinks: boolean }) {
  return (
    <section aria-labelledby="date-log-heading" className="flex flex-col gap-3">
      <h2 id="date-log-heading" className="text-lg font-semibold">
        Your dates
      </h2>
      <ul className="flex flex-col gap-3">
        {dates.map((date) => (
          <li key={date.id}>
            <DateRow date={date} today={today} canSendLinks={canSendLinks} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function DateRow({ date, today, canSendLinks }: { date: DateSummary; today: string; canSendLinks: boolean }) {
  const offer = date.linkOffer;
  const opensOn = !date.link && !offer.available ? offer.availableOn : null;
  return (
    <Card className="relative flex flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-medium [overflow-wrap:anywhere]">
            {/* The whole card opens the date; the call to action below sits above this link. */}
            <Link href={`/dates/${date.id}`} className="after:absolute after:inset-0 after:rounded-2xl after:content-['']">
              {date.label}
            </Link>
          </h3>
          <p className="mt-0.5 text-sm text-muted">
            {formatDay(date.dateOfDate, today)}
            <span aria-hidden> · </span>
            <span className="sr-only">, met through </span>
            {MET_VIA_LABELS[date.metVia]}
          </p>
        </div>
        <Badge>{outcomeText(date.displayOutcome)}</Badge>
      </div>
      {date.link ? <LinkStatus status={date.link.status} /> : null}
      {offer.available && canSendLinks ? (
        <LinkButton href={`/dates/${date.id}#feedback-link`} className="relative z-10 self-start">
          Get feedback link
        </LinkButton>
      ) : null}
      {opensOn ? <p className="text-sm text-muted">We&apos;ll offer a link on {formatDay(opensOn, today)}.</p> : null}
    </Card>
  );
}
