import "server-only";
import { cache } from "react";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { RETURN_PATH_HEADER, requesterLanding, requesterReturnPath } from "@/lib/return-path";
import { SESSION_COOKIE, peekRequesterSession, type UserRow } from "@/server/auth";
import { getAppContext } from "@/server/context";

/**
 * Session helpers for Server Components (pages and layouts). Route handlers use the guards in
 * @/server/auth instead; these read the same `sid` cookie and apply the same rules (banned
 * accounts read as signed out, suspended ones stay signed in).
 *
 * A layout's check doesn't re-run when the requester navigates between pages under it, so every
 * page that reads private data calls requirePageRequester() itself. The lookup is cached per
 * render, so a layout and its page share one database read.
 */

/**
 * The signed-in requester for this request, or null. Reads without renewing (a render can't send the
 * renewed cookie); the GET /api/account call from SessionKeepAlive slides the session and its cookie.
 */
export const getPageRequester = cache(async (): Promise<UserRow | null> => {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const ctx = await getAppContext();
  return peekRequesterSession(ctx, token);
});

/**
 * The signed-in requester, or a redirect: to /login without a session (carrying the page asked for,
 * so signing in comes back to it), and to /onboarding before onboarding is finished (unless
 * `onboarded: false`, which only the onboarding page passes).
 */
export async function requirePageRequester(options: { onboarded?: boolean } = {}): Promise<UserRow> {
  const user = await getPageRequester();
  if (!user) redirect(await signInPathForThisPage());
  if ((options.onboarded ?? true) && user.onboardedAt === null) redirect("/onboarding");
  return user;
}

/**
 * For the public entry pages (/ and /login): a signed-in requester goes straight into the app, to
 * `next` when it is an allowed requester page (the login page's `?next=`), onboarding first.
 */
export async function redirectIfSignedIn(next?: string | null): Promise<void> {
  const user = await getPageRequester();
  if (user) redirect(requesterLanding(homePathFor(user), next));
}

/**
 * The sign-in page, with `?next=` naming this request's page when it is one to come back to. The proxy
 * sets the header from the URL on every page request; prefetches skip the proxy and may carry any
 * header, so it is checked again here and can only ever name an allowed requester page.
 */
async function signInPathForThisPage(): Promise<string> {
  const next = requesterReturnPath((await headers()).get(RETURN_PATH_HEADER));
  return next ? `/login?next=${encodeURIComponent(next)}` : "/login";
}

/** Where a signed-in requester belongs: onboarding until it is finished, then the dashboard. */
export function homePathFor(user: Pick<UserRow, "onboardedAt">): "/onboarding" | "/dashboard" {
  return user.onboardedAt === null ? "/onboarding" : "/dashboard";
}
