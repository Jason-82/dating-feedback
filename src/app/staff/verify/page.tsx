import type { Metadata } from "next";
import { Card, PageShell } from "@/components/ui";
import { VerifySignIn } from "../_components/VerifySignIn";

export const metadata: Metadata = { title: "Staff sign-in" };

/** The page the emailed link opens. It reads nothing on the server: the token lives in the URL fragment. */
export default function StaffVerifyPage() {
  return (
    <PageShell title="Staff sign-in">
      <Card>
        <VerifySignIn />
      </Card>
    </PageShell>
  );
}
