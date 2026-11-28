import { createSession, SESSION_COOKIE } from "@/server/auth";
import { resetGrouping } from "@/server/responder/grouping";
import { BROWSER_COOKIE, resumeCookieName } from "@/server/responder";
import { GET as getState } from "@/app/api/r/[token]/route";
import { POST as postClose } from "@/app/api/r/[token]/close/route";
import { POST as postConsent } from "@/app/api/r/[token]/consent/route";
import { POST as postInterview } from "@/app/api/r/[token]/interview/route";
import { POST as postInterviewEnd } from "@/app/api/r/[token]/interview/end/route";
import { POST as postInterviewMessage } from "@/app/api/r/[token]/interview/message/route";
import { POST as postQuick } from "@/app/api/r/[token]/quick/route";
import { POST as postSafety } from "@/app/api/r/[token]/safety/route";
import type { QuickBody } from "@/lib/contracts";
import { CONSENT_VERSION } from "@/lib/copy";
import type { ResponderContext } from "@/lib/domain";
import type { TestContext } from "../../helpers/context";
import { makeDate, makeRequest, makeUser } from "../../helpers/fixtures";
import { callRoute, type CallOptions } from "../../helpers/http";

/**
 * Shared set-up for the responder route tests. Links are made with direct-insert fixtures; every
 * responder action goes through the route handlers, from a simulated browser (`Device`) that keeps
 * the cookies the routes set, the way a phone would.
 */

export const CONSENT_YES = { ageConfirmed: true, consentVersion: CONSENT_VERSION } as const;
export const CONSENT_UNDER_18 = { ageConfirmed: false, consentVersion: CONSENT_VERSION } as const;

/** A valid quick send for a single-date link: 2 worked, 2 didn't work, and a "when" answer. */
export const QUICK: QuickBody = {
  worked: ["positive.easy_to_talk_to", "planning.venue"],
  didntWork: ["conversation.work_talk", "fit.life_stage"],
  when: "later_in_date",
};

type Handler = (request: Request, routeContext: { params: Promise<{ token: string }> }) => Promise<Response>;

/** Every responder route, by what it does. */
export const ROUTES = {
  state: { handler: getState as Handler, path: "", method: "GET" },
  consent: { handler: postConsent as Handler, path: "/consent", method: "POST" },
  quick: { handler: postQuick as Handler, path: "/quick", method: "POST" },
  interview: { handler: postInterview as Handler, path: "/interview", method: "POST" },
  message: { handler: postInterviewMessage as Handler, path: "/interview/message", method: "POST" },
  end: { handler: postInterviewEnd as Handler, path: "/interview/end", method: "POST" },
  close: { handler: postClose as Handler, path: "/close", method: "POST" },
  safety: { handler: postSafety as Handler, path: "/safety", method: "POST" },
} as const;
export type RouteName = keyof typeof ROUTES;

/** A valid body for each write route, for tests that only care whether the call is let through. */
export const VALID_BODIES: Record<Exclude<RouteName, "state">, unknown> = {
  consent: CONSENT_YES,
  quick: QUICK,
  interview: undefined,
  message: { text: "The walk by the river was lovely." },
  end: undefined,
  close: { reason: "stop" },
  safety: { category: "other", details: "Something felt off." },
};

/**
 * Calls one responder route for a token, with the given cookies and body. `ip` is the client address,
 * sent the way a proxy reports it (X-Forwarded-For); without one the routes read no usable network.
 */
export async function callResponder(
  name: RouteName,
  token: string,
  options: {
    body?: unknown;
    cookies?: Record<string, string>;
    origin?: string | null;
    headers?: Record<string, string>;
    rawBody?: string;
    ip?: string;
  } = {},
) {
  const { handler, path, method } = ROUTES[name];
  const call: CallOptions<{ token: string }> = {
    method,
    path: `/api/r/${token}${path}`,
    params: { token },
    body: options.body,
    rawBody: options.rawBody,
    cookies: options.cookies,
    headers: options.ip === undefined ? options.headers : { "x-forwarded-for": options.ip, ...options.headers },
    origin: options.origin,
  };
  return callRoute(handler, call);
}

/**
 * One browser on one link. It sends the cookies it holds and keeps the ones each response sets
 * (Max-Age=0 removes a cookie), so a test reads like a responder tapping through the pages. `ip`
 * is the network it calls from (see callResponder).
 */
export class Device {
  readonly cookies: Record<string, string>;

  constructor(
    readonly token: string,
    cookies: Record<string, string> = {},
    readonly ip?: string,
  ) {
    this.cookies = { ...cookies };
  }

  async call(name: RouteName, body?: unknown) {
    const response = await callResponder(name, this.token, { body, cookies: this.cookies, ip: this.ip });
    this.absorb(response.headers);
    return response;
  }

  state() {
    return this.call("state");
  }

  consent(body: unknown = CONSENT_YES) {
    return this.call("consent", body);
  }

  get resumeCookie(): string | undefined {
    return this.cookies[resumeCookieName(this.token)];
  }

  get browserCookie(): string | undefined {
    return this.cookies[BROWSER_COOKIE];
  }

  private absorb(headers: Headers): void {
    for (const line of headers.getSetCookie()) {
      const cookie = parseSetCookie(line);
      if (cookie.attributes["max-age"] === "0") delete this.cookies[cookie.name];
      else this.cookies[cookie.name] = cookie.value;
    }
  }
}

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

export function setCookies(headers: Headers): ParsedSetCookie[] {
  return headers.getSetCookie().map(parseSetCookie);
}

/** t.reset() (tables, clock, rate limits, logs) plus the in-memory self-answering check. */
export async function resetAll(t: TestContext): Promise<void> {
  await t.reset();
  resetGrouping();
}

export interface TestLink {
  token: string;
  requestId: string;
  requesterId: string;
  dateId: string;
  expiresAt: Date;
}

/** An onboarded requester ("Alex", they), a date on Oct 30 and a link, all made now unless told otherwise. */
export async function makeLink(
  t: TestContext,
  options: {
    requesterId?: string;
    context?: ResponderContext;
    createdAt?: Date;
    status?: "live" | "expired" | "stopped" | "wrong_person" | "withdrawn";
    requesterStatus?: "active" | "suspended" | "banned";
  } = {},
): Promise<TestLink> {
  const requesterId = options.requesterId ?? (await makeUser(t.ctx, { status: options.requesterStatus })).id;
  const date = await makeDate(t.ctx, requesterId, {
    dateOfDate: "2026-10-30",
    outcome: options.context === "ended_after_dates" ? "ended" : "no",
  });
  const request = await makeRequest(t.ctx, date, { context: options.context, createdAt: options.createdAt, status: options.status });
  return { token: request.token, requestId: request.id, requesterId, dateId: date.id, expiresAt: request.expiresAt };
}

/** The link owner's signed-in browser: a requester session cookie for the link's requester. */
export async function ownerCookies(t: TestContext, link: TestLink): Promise<Record<string, string>> {
  const session = await createSession(t.ctx, { userId: link.requesterId });
  return { [SESSION_COOKIE]: session.token };
}

/** A valid interviewer reply, as the model would send it. */
export function replyJson(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    message: "What made that good?",
    topic: 1,
    is_probe: false,
    end: false,
    safety_flag: false,
    self_harm_flag: false,
    minor_flag: false,
    ...fields,
  });
}
