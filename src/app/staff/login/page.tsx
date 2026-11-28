import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Card, PageShell } from "@/components/ui";
import { MAGIC_LINK_TTL_MINUTES } from "@/server/auth";
import { LoginForm } from "../_components/LoginForm";
import { getSignedInStaff, STAFF_HOME_PATH } from "../_components/staff-page";

export const metadata: Metadata = { title: "Staff sign-in" };

export default async function StaffLoginPage() {
  const { staff } = await getSignedInStaff();
  if (staff) redirect(STAFF_HOME_PATH);

  return (
    <PageShell title="Staff sign-in" subtitle="Moderation console. We'll email you a link that signs you in.">
      <Card>
        <LoginForm minutesValid={MAGIC_LINK_TTL_MINUTES} />
      </Card>
    </PageShell>
  );
}
