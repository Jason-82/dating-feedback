"use client";

import { useEffect } from "react";
import { api } from "@/lib/api-client";

/**
 * Calls GET /api/account once per app load, which is what keeps an active requester signed in: it
 * slides the session and sends the renewed cookie with it. Page renders (Server Components can't
 * set cookies) and the API routes that send no cookie only read the session, because a session
 * slid without its cookie would outlive the browser's copy. Renders nothing and ignores failures:
 * pages check auth themselves.
 */
export function SessionKeepAlive() {
  useEffect(() => {
    api("/api/account").catch(() => undefined);
  }, []);
  return null;
}
