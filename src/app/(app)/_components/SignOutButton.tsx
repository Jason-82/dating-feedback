"use client";

import { useState } from "react";
import { Button } from "@/components/ui";
import { api } from "@/lib/api-client";
import { forgetAllLinks } from "../dates/_lib/link-storage";

/** Ends the session, then loads /login fresh. */
export function SignOutButton() {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function signOut() {
    setPending(true);
    setFailed(false);
    try {
      await api<void>("/api/auth/logout", { method: "POST" });
      // Raw feedback links kept for "Copy link again" don't stay behind on a shared phone.
      forgetAllLinks();
      // A full page load (not a client navigation) drops what the router cached from the signed-in
      // pages, which matters on a shared phone.
      window.location.replace("/login");
    } catch {
      setPending(false);
      setFailed(true);
    }
  }

  return (
    <div className="flex items-center gap-2">
      {failed ? (
        <p role="alert" className="text-sm text-negative">
          Couldn&apos;t sign out. Try again.
        </p>
      ) : null}
      <Button variant="ghost" loading={pending} onClick={() => void signOut()}>
        Sign out
      </Button>
    </div>
  );
}
