"use client";

import { useEffect } from "react";
import { api } from "@/lib/api-client";

/**
 * Calls GET /api/account once per app load. Sessions slide on the server, but Server Components
 * can't set cookies; this API call is how a renewed cookie gets back to the browser (the route
 * sends it whenever the request slid the session). See the note on getPageRequester about page
 * renders sliding the session first. Renders nothing and ignores failures: pages check auth themselves.
 */
export function SessionKeepAlive() {
  useEffect(() => {
    api("/api/account").catch(() => undefined);
  }, []);
  return null;
}
