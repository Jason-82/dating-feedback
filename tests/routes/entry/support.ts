import { createSession, SESSION_COOKIE } from "@/server/auth";
import type { EmailMessage } from "@/server/email/types";
import type { TestContext } from "../../helpers/context";
import { makeUser } from "../../helpers/fixtures";

/** Helpers shared by the entry-area route tests (sign-in, onboarding, account, health). */

export interface ParsedSetCookie {
  name: string;
  value: string;
  /** Attribute names lower-cased; flag attributes (HttpOnly, Secure) map to true. */
  attributes: Record<string, string | true>;
}

export function parseSetCookie(header: string): ParsedSetCookie {
  const [pair = "", ...rest] = header.split(";").map((part) => part.trim());
  const eq = pair.indexOf("=");
  const attributes: Record<string, string | true> = {};
  for (const part of rest) {
    const idx = part.indexOf("=");
    if (idx === -1) attributes[part.toLowerCase()] = true;
    else attributes[part.slice(0, idx).toLowerCase()] = part.slice(idx + 1);
  }
  return { name: pair.slice(0, eq), value: decodeURIComponent(pair.slice(eq + 1)), attributes };
}

/** Every Set-Cookie header on a response, parsed. */
export function setCookies(headers: Headers): ParsedSetCookie[] {
  return headers.getSetCookie().map(parseSetCookie);
}

export function setCookieNamed(headers: Headers, name: string): ParsedSetCookie | undefined {
  return setCookies(headers).find((cookie) => cookie.name === name);
}

/** The raw token from a sign-in email's link fragment (`#t=`). */
export function tokenFromEmail(message: EmailMessage | undefined): string {
  const match = message ? /#t=([A-Za-z0-9_-]+)/.exec(message.text) : null;
  if (!match?.[1]) throw new Error("No sign-in link in the email");
  return match[1];
}

/** A requester (onboarded unless told otherwise) with a live session; `cookies` is ready for callRoute. */
export async function signedInRequester(t: TestContext, overrides: Parameters<typeof makeUser>[1] = {}) {
  const user = await makeUser(t.ctx, overrides);
  const session = await createSession(t.ctx, { userId: user.id });
  return { user, session, cookies: { [SESSION_COOKIE]: session.token } };
}
