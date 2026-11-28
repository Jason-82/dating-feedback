"use client";

import { useParams } from "next/navigation";
import { ErrorApp } from "../_components/ResponderApp";

/**
 * Something unexpected failed while loading the link (never a message about the link itself). The
 * "Report a safety concern" entry stays (spec: it sits on every responder screen).
 */
export default function ResponderError({ retry }: { error: unknown; retry: () => void }) {
  const params = useParams<{ token: string }>();
  const token = typeof params?.token === "string" && params.token !== "" ? params.token : null;
  return <ErrorApp token={token} onRetry={() => retry()} />;
}
