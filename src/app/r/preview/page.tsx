import { addDays } from "@/server/clock";
import { getAppContext } from "@/server/context";
import { formatDateLabel } from "@/server/responder";
import type { ResponderState } from "@/lib/contracts";
import { CONSENT_VERSION } from "@/lib/copy";
import { LINK_TTL_DAYS, type ResponderContext } from "@/lib/domain";
import { ResponderApp } from "../_components/ResponderApp";

/**
 * /r/preview?context=single_date|ended_after_dates: the requester's "Preview what they'll see".
 * The real responder flow with demo data (Alex, they, today's date) and no token, so every tap is
 * simulated in the browser and nothing is sent anywhere.
 */
export default async function ResponderPreviewPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const context: ResponderContext = (await searchParams).context === "ended_after_dates" ? "ended_after_dates" : "single_date";
  const ctx = await getAppContext();
  const now = ctx.clock.now();
  const state: ResponderState = {
    state: "live",
    firstName: "Alex",
    pronoun: "they",
    dateLabel: formatDateLabel(now.toISOString().slice(0, 10)),
    context,
    expiresAt: addDays(now, LINK_TTL_DAYS).toISOString(),
    consentVersion: CONSENT_VERSION,
    preview: true,
    session: null,
  };
  return <ResponderApp key={context} token={null} state={state} appName={ctx.config.appName} />;
}
