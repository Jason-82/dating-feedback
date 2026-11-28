"use client";

import { useState } from "react";
import { Button } from "@/components/ui";
import { api } from "@/lib/api-client";

export function SignOutButton() {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function signOut() {
    setPending(true);
    setFailed(false);
    try {
      await api("/api/auth/staff/logout", { method: "POST" });
      // A full page load rather than a client navigation, so no console page or case content
      // stays in this tab's memory or router cache after signing out.
      window.location.replace("/staff/login");
    } catch {
      setPending(false);
      setFailed(true);
    }
  }

  return (
    <span className="inline-flex items-center gap-2">
      <Button variant="ghost" onClick={signOut} loading={pending}>
        Sign out
      </Button>
      {failed ? (
        <span role="alert" className="text-sm text-negative">
          Couldn&apos;t sign out. Try again.
        </span>
      ) : null}
    </span>
  );
}
