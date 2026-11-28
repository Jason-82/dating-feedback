import type { Metadata } from "next";
import type { ReactNode } from "react";
import { z } from "zod";
import { Button, Card, LinkButton, Notice, TextInput } from "@/components/ui";
import { MESSAGE_TEMPLATES } from "@/lib/copy";
import type { TemplateId } from "@/lib/domain";
import { MINUTE_MS } from "@/server/clock";
import { FAST_ANSWER_MS, getMetrics, REQUESTER_RETENTION, type MetricsReport, type Ratio } from "@/server/moderation";
import { formatDate, formatNumber, formatPercent } from "../_components/format";
import { requireStaffPage } from "../_components/staff-page";
import { StaffShell } from "../_components/StaffShell";

export const metadata: Metadata = { title: "Metrics" };

/**
 * Spec (Metrics and gate targets), gate 1 (beta). Proposals until they're confirmed before the beta;
 * shown as plain text, not judged. Kept here until src/lib/domain.ts has a home for them.
 */
const GATE_1_TARGETS = {
  responseRate: "25%",
  interviewShare: "30%",
  specificInterviews: "60%",
  reportRating: "4.0",
  newInformation: "50%",
} as const;

/** "Links answered within 10 minutes of being made" (spec: Privacy, safety and abuse prevention). */
const FAST_ANSWER_MINUTES = FAST_ANSWER_MS / MINUTE_MS;

const SinceDate = z.iso.date();

/** The page's ?since= (a date input's YYYY-MM-DD); anything else falls back to all time with a note. */
function readSince(raw: string | string[] | undefined): { date: Date | null; value: string; invalid: boolean } {
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";
  if (value === "") return { date: null, value, invalid: false };
  return SinceDate.safeParse(value).success
    ? { date: new Date(`${value}T00:00:00.000Z`), value, invalid: false }
    : { date: null, value: "", invalid: true };
}

export default async function StaffMetricsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { ctx } = await requireStaffPage();
  const since = readSince((await searchParams).since);
  const metrics = await getMetrics(ctx, { since: since.date });

  return (
    <StaffShell
      current="metrics"
      title="Metrics"
      subtitle={since.date ? `Since ${formatDate(metrics.since ?? since.date.toISOString())} (UTC)` : "All time"}
    >
      <div className="flex flex-col gap-8">
        <SinceForm value={since.value} filtered={since.date !== null} invalid={since.invalid} />
        <GateMetrics gate={metrics.gate} />
        <TrackedMetrics tracked={metrics.tracked} />
        <p className="text-sm text-muted">
          Service-wide totals only. Each figure counts activity that started in the period: links by when they were made, reports by
          release, safety reports by when they were filed.
        </p>
      </div>
    </StaffShell>
  );
}

function SinceForm({ value, filtered, invalid }: { value: string; filtered: boolean; invalid: boolean }) {
  return (
    <div className="flex flex-col gap-3">
      {invalid ? <Notice tone="warning">That start date wasn&apos;t a valid date, so these are all-time figures.</Notice> : null}
      <form method="get" action="/staff/metrics" className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="metrics-since" className="text-sm font-medium">
            Since (UTC)
          </label>
          {/* scheme-light-dark: the native calendar icon and picker follow the device's light or dark mode. */}
          <TextInput id="metrics-since" name="since" type="date" defaultValue={value} className="w-auto scheme-light-dark" />
        </div>
        <Button type="submit" variant="secondary">
          Show
        </Button>
        {filtered ? (
          <LinkButton href="/staff/metrics" prefetch={false} variant="ghost">
            All time
          </LinkButton>
        ) : null}
      </form>
    </div>
  );
}

function GateMetrics({ gate }: { gate: MetricsReport["gate"] }) {
  return (
    <section aria-labelledby="gate-metrics" className="flex flex-col gap-3">
      <div>
        <h2 id="gate-metrics" className="text-lg font-semibold">
          Gate metrics
        </h2>
        <p className="text-sm text-muted">
          Do people answer, and are the reports useful? Targets are the spec&apos;s proposals for the beta, still to be confirmed.
        </p>
      </div>
      <ul className="flex flex-col gap-3">
        <RatioCard
          name="Response rate"
          definition="Responses (quick or interview) divided by links sent"
          ratio={gate.responseRate}
          target={GATE_1_TARGETS.responseRate}
        />
        <RatioCard
          name="Interview share"
          definition="Responses that include an interview, divided by responses"
          ratio={gate.interviewShare}
          target={GATE_1_TARGETS.interviewShare}
        />
        <RatioCard
          name="Specific interviews"
          definition="Interviews with at least one concrete behavior or moment, divided by interviews"
          ratio={gate.specificInterviews}
          target={GATE_1_TARGETS.specificInterviews}
        />
        <MetricCard
          name="Report rating"
          definition="Average requester rating of a report, 1 to 5"
          value={formatNumber(gate.reportRating.average)}
          detail={`${gate.reportRating.ratedReports} rated of ${gate.reportRating.releasedReports} released`}
          target={GATE_1_TARGETS.reportRating}
        />
        <RatioCard
          name="New information"
          definition="Reports the requester says told them something new, divided by reports with an answer"
          ratio={gate.newInformation}
          target={GATE_1_TARGETS.newInformation}
        />
      </ul>
    </section>
  );
}

function TrackedMetrics({ tracked }: { tracked: MetricsReport["tracked"] }) {
  const safety = tracked.safetyReportsPer100Links;
  return (
    <section aria-labelledby="tracked-metrics" className="flex flex-col gap-3">
      <h2 id="tracked-metrics" className="text-lg font-semibold">
        Also tracked
      </h2>
      <ul className="flex flex-col gap-3">
        <MetricCard name="Links made" value={String(tracked.linksMade)} detail="Including links of dates deleted since" />
        <MetricCard name="Responses" value={String(tracked.responsesWithContent)} detail="Responses with at least one answer" />
        <RatioCard name="Dates that got a link" definition="Logged dates with a link, divided by logged dates" ratio={tracked.datesWithLink} />
        <RatioCard
          name={`Answered within ${FAST_ANSWER_MINUTES} minutes`}
          definition={`Links first answered within ${FAST_ANSWER_MINUTES} minutes of being made, divided by links made. No automatic flag.`}
          ratio={tracked.fastAnswers}
        />
        <MetricCard
          name="Safety reports per 100 links"
          value={formatNumber(safety.value)}
          detail={`${safety.safetyReports} reports, ${safety.links} links`}
        />
        <MetricCard
          name="Time to close a safety report"
          value={tracked.hoursToResolve.median === null ? "–" : `${formatNumber(tracked.hoursToResolve.median)} hours`}
          detail={`Median over ${tracked.hoursToResolve.resolved} closed`}
        />
        <RatioCard
          name="Requester retention"
          definition={`Requesters with ${REQUESTER_RETENTION.minDates} or more logged dates within ${REQUESTER_RETENTION.windowDays} days, divided by requesters who logged any`}
          ratio={tracked.requesterRetention}
        />
      </ul>
      <TemplateList rows={tracked.byTemplate} />
    </section>
  );
}

const TEMPLATE_TITLES: Record<TemplateId, string> = {
  after_no: MESSAGE_TEMPLATES.after_no.title,
  after_silence: MESSAGE_TEMPLATES.after_silence.title,
  after_ended: MESSAGE_TEMPLATES.after_ended.title,
  link_only: "Link only (their own words)",
};

/** One small card per template: four figures fit a phone screen without scrolling sideways. */
function TemplateList({ rows }: { rows: MetricsReport["tracked"]["byTemplate"] }) {
  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-medium">By message template</h3>
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {rows.map((row) => (
          <li key={row.templateId}>
            <Card className="flex flex-col gap-2">
              <h4 className="font-medium">{TEMPLATE_TITLES[row.templateId]}</h4>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                <TemplateFigure label="Links" value={String(row.links)} />
                <TemplateFigure label="Wrong person" value={String(row.wrongPerson)} />
                <TemplateFigure label="Stop rate" value={`${formatPercent(row.stopRate)} (${row.stopped})`} />
                <TemplateFigure label="Response rate" value={`${formatPercent(row.responseRate)} (${row.responsesWithContent})`} />
              </dl>
            </Card>
          </li>
        ))}
      </ul>
    </div>
  );
}

function TemplateFigure({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-muted">{label}</dt>
      <dd className="font-medium tabular-nums">{value}</dd>
    </div>
  );
}

function RatioCard({ name, definition, ratio, target }: { name: string; definition: string; ratio: Ratio; target?: string }) {
  return (
    <MetricCard
      name={name}
      definition={definition}
      value={formatPercent(ratio.value)}
      detail={`${ratio.numerator} of ${ratio.denominator}`}
      target={target}
    />
  );
}

function MetricCard({
  name,
  definition,
  value,
  detail,
  target,
}: {
  name: string;
  definition?: string;
  value: string;
  detail?: ReactNode;
  target?: string;
}) {
  return (
    <li>
      <Card className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between gap-4">
          <h3 className="min-w-0 font-medium">{name}</h3>
          <p className="shrink-0 whitespace-nowrap text-xl font-semibold tabular-nums">{value}</p>
        </div>
        {definition ? <p className="text-sm text-muted">{definition}</p> : null}
        <p className="text-sm">
          {detail}
          {target ? <span className="text-muted"> · Proposed beta target: {target}</span> : null}
        </p>
      </Card>
    </li>
  );
}
