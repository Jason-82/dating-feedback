import { cookies } from "next/headers";
import { SESSION_COOKIE } from "@/server/auth";
import { getAppContext } from "@/server/context";
import { isAppError } from "@/server/errors";
import { getResponderState, resumeCookieName } from "@/server/responder";
import type { ResponderState } from "@/lib/contracts";
import { ResponderApp } from "../_components/ResponderApp";
import { AppName, Shell } from "../_components/Shell";

/**
 * /r/{token}: the page a responder opens from the requester's message. It reads the link's state
 * the way GET /api/r/{token} does (this device's resume cookie, and the requester session cookie
 * only to spot the owner's preview) and hands it to the client flow. Metadata stays the root
 * layout's generic title: link previews must never show the first name.
 */
export default async function ResponderPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const jar = await cookies();
  const ctx = await getAppContext();
  let state: ResponderState;
  try {
    state = await getResponderState(ctx, token, {
      resumeToken: jar.get(resumeCookieName(token))?.value,
      ownerSessionToken: jar.get(SESSION_COOKIE)?.value,
    });
  } catch (error) {
    if (isAppError(error) && error.code === "rate_limited") return <Busy token={token} message={error.message} appName={ctx.config.appName} />;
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

/** Too many calls on this link in the last minute: a plain page that works without JavaScript. */
function Busy({ token, message, appName }: { token: string; message: string; appName: string }) {
  return (
    <Shell header={<AppName name={appName} />}>
      <h1 className="text-xl font-semibold tracking-tight">{message}</h1>
      <a
        href={`/r/${encodeURIComponent(token)}`}
        className="mt-6 inline-flex min-h-11 items-center rounded-xl border border-line bg-surface px-4 text-sm font-medium hover:bg-surface-2"
      >
        Try again
      </a>
    </Shell>
  );
}
