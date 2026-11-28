import { headers } from "next/headers";
import { getAppContext } from "@/server/context";
import { isAppError } from "@/server/errors";
import { getResponderState, readResponderDeviceFromHeaders } from "@/server/responder";
import type { ResponderState } from "@/lib/contracts";
import { BusyApp, ResponderApp } from "../_components/ResponderApp";

/**
 * /r/{token}: the page a responder opens from the requester's message. It reads this device the way
 * the responder routes do (its resume cookie, the requester session cookie only to spot the owner's
 * preview, and the rb cookie and IP, which only pick its rate-limit budget and are stored only as a
 * keyed hash) and hands the link's state to the client flow. Metadata stays the root layout's generic title: link previews
 * must never show the first name.
 */
export default async function ResponderPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const ctx = await getAppContext();
  const device = readResponderDeviceFromHeaders(await headers(), token, ctx.config.clientIpHeader);
  let state: ResponderState;
  try {
    state = await getResponderState(ctx, token, device);
  } catch (error) {
    if (isAppError(error) && error.code === "rate_limited") return <BusyApp token={token} message={error.message} appName={ctx.config.appName} />;
    throw error;
  }
  return <ResponderApp key={progressKey(state)} token={token} state={state} appName={ctx.config.appName} />;
}

/**
 * Remounts the flow when a refresh finds this device somewhere else (after a conflict, say), so it
 * starts over from the server's view instead of keeping stale local screens.
 */
function progressKey(state: ResponderState): string {
  if (state.state !== "live") return state.state;
  const session = state.session;
  if (!session) return state.preview ? "preview" : "fresh";
  return [session.quickSubmitted ? "quick" : "no-quick", session.interview, session.messages?.length ?? 0].join(":");
}
