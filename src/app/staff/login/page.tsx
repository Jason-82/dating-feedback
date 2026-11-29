import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Card, PageShell } from "@/components/ui";
import { MAGIC_LINK_TTL_MINUTES } from "@/server/auth";
import { isStaging } from "@/server/config";
import { LoginForm } from "../_components/LoginForm";
import { consoleReturnPath } from "../_components/return-path";
import { getSignedInStaff, STAFF_HOME_PATH } from "../_components/staff-page";

export const metadata: Metadata = { title: "Staff sign-in" };

/** `?next=` names a console page to go back to after signing in (the test panel's "Sign in again"). */
export default async function StaffLoginPage({ searchParams }: { searchParams?: Promise<Record<string, string | string[] | undefined>> } = {}) {
  const { ctx, staff } = await getSignedInStaff();
  const next = consoleReturnPath((await searchParams)?.next);
  if (staff) redirect(next ?? STAFF_HOME_PATH);

  return (
    <PageShell title="Staff sign-in" subtitle="Moderation console. We'll email you a link that signs you in.">
      <Card>
        <LoginForm minutesValid={MAGIC_LINK_TTL_MINUTES} testPasscode={isStaging(ctx.config)} next={next ?? undefined} />
      </Card>
    </PageShell>
  );
}
