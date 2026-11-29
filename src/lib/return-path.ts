/**
 * The requester sign-in return path (decision 9): someone who has to sign in first, from an emailed
 * report link, a bookmark or an expired session, lands back on the page they asked for. The path
 * travels in `?next=` on the sign-in page, in the sign-in email's link and in a short-lived OAuth
 * cookie, and every hop checks it again here, because each of those can be crafted by someone else.
 * Client-safe: the verify page and the sign-in form check it too.
 */

/**
 * The request header the proxy sets on every page request it handles, from the URL, and removes when
 * the page isn't one to come back to, so a value the browser sent never reaches a page. Server
 * Components can't see the URL; requirePageRequester reads this instead.
 */
export const RETURN_PATH_HEADER = "x-return-path";

/** The same cap as the sign-in request's `next` (MagicLinkBody), so a long value is refused before any matching. */
const MAX_RETURN_PATH_LENGTH = 64;

/** Requester pages worth landing on that name nothing but themselves. */
const EXACT_PATHS: ReadonlySet<string> = new Set(["/dashboard", "/dates/new", "/reports", "/reports/all-time", "/settings"]);

/** One date or one report, by the lowercase uuid the app gives every row. */
const ID_PATH = /^\/(?:dates|reports)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A requester page to land on after signing in, or null. Exact shapes only, so a crafted link can't
 * leave the site or reach the console: no query, fragment, trailing slash, `//`, backslash or encoded
 * character can match, and nothing under /r/, /staff, /api or /onboarding.
 */
export function requesterReturnPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_RETURN_PATH_LENGTH) return null;
  return EXACT_PATHS.has(value) || ID_PATH.test(value) ? value : null;
}

/**
 * Where a requester lands once signed in. `home` is the server's choice: onboarding until it is
 * finished, which always comes first, else the dashboard, which the page they asked for replaces
 * when it is an allowed one.
 */
export function requesterLanding(home: string, requested: unknown): string {
  return home === "/onboarding" ? home : (requesterReturnPath(requested) ?? home);
}
