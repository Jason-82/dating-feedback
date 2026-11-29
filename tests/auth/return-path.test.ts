import { describe, expect, it } from "vitest";
import { MagicLinkBody } from "@/lib/contracts";
import { RETURN_PATH_HEADER, requesterLanding, requesterReturnPath } from "@/lib/return-path";

/**
 * Decision 9's allowlist: the only pages a sign-in can come back to. Every hop (the login page, the
 * magic-link service, the verify page, the OAuth cookie, the page redirect) checks values with it, so
 * these cases are the whole defence against an open redirect.
 */

const DATE_ID = "0b6f6d1e-2a4b-4c8e-9a1f-1c2d3e4f5a6b";
const REPORT_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

const ALLOWED = [
  "/dashboard",
  "/dates/new",
  `/dates/${DATE_ID}`,
  "/reports",
  "/reports/all-time",
  `/reports/${REPORT_ID}`,
  "/settings",
];

/** Spellings that try to leave the site, reach another part of it, or smuggle something past a looser check. */
const OPEN_REDIRECTS = [
  "https://evil.com",
  "http://evil.com",
  "https:evil.com",
  "//evil.com",
  "///evil.com",
  "/\\evil.com",
  "\\\\evil.com",
  "\\/evil.com",
  "/%2F%2Fevil.com",
  "/%2f%2fevil.com",
  "/%5Cevil.com",
  "%2F%2Fevil.com",
  "javascript:alert(1)",
  "data:text/html,hi",
  "evil.com",
  "dashboard",
  "/dashboard@evil.com",
  "/dashboard:evil.com",
  "//dashboard",
  "/./dashboard",
  "/dashboard/.",
  "/reports/../staff",
  "/reports/./all-time",
  "/reports/%2e%2e/staff",
  "/reports/..%2Fstaff",
  "/dates/../../evil.com",
];

const OTHER_PARTS_OF_THE_SITE = [
  "/",
  "",
  "/staff",
  "/staff/test",
  "/staff/login",
  "/r/x",
  "/r/abcdefghijklmnopqrstuv",
  "/api/reports",
  "/api/auth/oauth/google",
  "/onboarding",
  "/login",
  "/auth/verify",
  `/dates/${DATE_ID}/link`,
  `/reports/${REPORT_ID}/rating`,
  "/dates",
  "/settings/account",
];

const NEAR_MISSES = [
  "/dashboard?x=1",
  "/dashboard?next=//evil.com",
  "/dashboard#x",
  "/dashboard/",
  "/reports/",
  "/reports/all-time/",
  `/reports/${REPORT_ID}/`,
  `/reports/${REPORT_ID}?x`,
  `/reports/${REPORT_ID}#x`,
  "/dashboard//",
  "/Dashboard",
  "/DASHBOARD",
  "/dates/New",
  `/reports/${REPORT_ID.toUpperCase()}`,
  `/reports/${REPORT_ID.slice(0, 8).toUpperCase()}${REPORT_ID.slice(8)}`,
  `/reports/${REPORT_ID.replaceAll("-", "")}`,
  `/reports/${REPORT_ID}0`,
  `/reports/${REPORT_ID.slice(1)}`,
  `/reports/{${REPORT_ID}}`,
  "/reports/g0000000-0000-0000-0000-000000000000",
  "/dash%62oard",
  "%2Fdashboard",
  "/dashboard%00",
  "/dashboard\u0000",
  " /dashboard",
  "/dashboard ",
  "\t/dashboard",
  "/dashboard\n",
  "/dashboard\r\n",
  "/dashboard ",
  "/ｄashboard",
  "‮/dashboard",
  "/settings;evil",
];

describe("requesterReturnPath", () => {
  it("allows exactly the seven requester page shapes", () => {
    for (const path of ALLOWED) expect(requesterReturnPath(path), path).toBe(path);
  });

  it("refuses every spelling of a way off the site", () => {
    for (const value of OPEN_REDIRECTS) expect(requesterReturnPath(value), JSON.stringify(value)).toBeNull();
  });

  it("refuses every other part of the site: responder links, the console, the API, onboarding, sub-pages", () => {
    for (const value of OTHER_PARTS_OF_THE_SITE) expect(requesterReturnPath(value), JSON.stringify(value)).toBeNull();
  });

  it("refuses queries, fragments, trailing slashes, other cases, malformed uuids, encoded characters and whitespace", () => {
    for (const value of NEAR_MISSES) expect(requesterReturnPath(value), JSON.stringify(value)).toBeNull();
  });

  it("refuses anything that isn't a string", () => {
    for (const value of [undefined, null, 0, 42, true, {}, ["/dashboard"], { toString: () => "/dashboard" }, new String("/dashboard"), Symbol("x")]) {
      expect(requesterReturnPath(value), String(typeof value)).toBeNull();
    }
  });

  it("refuses anything over 64 characters before matching it", () => {
    expect(requesterReturnPath(`/reports/${REPORT_ID}${"a".repeat(64)}`)).toBeNull();
    expect(requesterReturnPath(`/dashboard${"/".repeat(60)}`)).toBeNull();
    expect(requesterReturnPath("/".repeat(10_000))).toBeNull();
    // The longest allowed path is well inside the cap the sign-in request's `next` shares.
    expect(Math.max(...ALLOWED.map((path) => path.length))).toBeLessThanOrEqual(64);
  });

  it("only ever allows a single-slash path of lowercase letters, digits and dashes under the four requester sections", () => {
    // Every allowed path, with each dangerous character put in at each position or swapped for each
    // character: whatever is still allowed must have this safe shape (most mutations are refused).
    const dangerous = ["/", "\\", "%", ".", "?", "#", "@", ":", " ", "\t", "\n", "A", "Z", "~", "&", "=", ";", "'", '"', "<", "\u0000"];
    let checked = 0;
    for (const path of ALLOWED) {
      for (let position = 0; position <= path.length; position++) {
        for (const character of dangerous) {
          for (const mutated of [path.slice(0, position) + character + path.slice(position), path.slice(0, position) + character + path.slice(position + 1)]) {
            checked++;
            const allowed = requesterReturnPath(mutated);
            if (allowed === null) continue;
            expect(allowed, JSON.stringify(mutated)).toBe(mutated);
            expect(allowed, JSON.stringify(mutated)).toMatch(/^\/(dashboard|dates|reports|settings)(\/[a-z0-9-]+)?$/);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });
});

describe("requesterLanding", () => {
  it("sends an unfinished account to onboarding first, whatever was asked for", () => {
    for (const requested of [...ALLOWED, null, undefined, "//evil.com"]) expect(requesterLanding("/onboarding", requested)).toBe("/onboarding");
  });

  it("sends an onboarded requester to the page they asked for when it is an allowed one", () => {
    for (const requested of ALLOWED) expect(requesterLanding("/dashboard", requested)).toBe(requested);
  });

  it("keeps the server's choice for anything else", () => {
    for (const requested of [...OPEN_REDIRECTS, ...OTHER_PARTS_OF_THE_SITE, ...NEAR_MISSES, null, undefined, 42]) {
      expect(requesterLanding("/dashboard", requested), JSON.stringify(requested)).toBe("/dashboard");
    }
  });
});

describe("the sign-in request's next", () => {
  it("reads anything but a short string as none, so the request still goes through", () => {
    const parse = (next: unknown) => MagicLinkBody.parse({ email: "person@example.com", next });
    expect(parse("/dashboard").next).toBe("/dashboard");
    expect(parse("//evil.com").next).toBe("//evil.com"); // passed on, then dropped by requesterReturnPath
    for (const next of [42, null, ["/dashboard"], { path: "/dashboard" }, "/".repeat(65)]) expect(parse(next).next).toBeUndefined();
    expect(MagicLinkBody.parse({ email: "person@example.com" }).next).toBeUndefined();
  });
});

it("names the request header the proxy sets", () => {
  expect(RETURN_PATH_HEADER).toBe("x-return-path");
});
