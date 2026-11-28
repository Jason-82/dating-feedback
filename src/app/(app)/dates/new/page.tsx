import { PageShell } from "@/components/ui";
import { getAppContext } from "@/server/context";
import { DATE_MAX_AGE_DAYS, LABEL_MAX_CHARS } from "@/server/dates/service";
import { today as requesterToday } from "@/server/dates/today";
import { addDaysToDay } from "@/server/reports/periods";
import { requirePageRequester } from "../../../_lib/session";
import { NewDateForm } from "./_components/NewDateForm";

/** Log a date. Days are the requester's own (their time zone), as the server counts them. */
export default async function NewDatePage() {
  const user = await requirePageRequester();
  const ctx = await getAppContext();
  const today = requesterToday(ctx, user);
  return (
    <PageShell title="Log a date" back={{ href: "/dashboard", label: "Dashboard" }}>
      <NewDateForm today={today} earliest={addDaysToDay(today, -DATE_MAX_AGE_DAYS)} labelMax={LABEL_MAX_CHARS} />
    </PageShell>
  );
}
