import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { RETURN_PATH_HEADER } from "@/lib/return-path";
import { setAppContext } from "@/server/context";
import { createTestContext, type TestContext } from "../../helpers/context";
import { signedInRequester } from "./support";

/**
 * Decision 9, the page side: a signed-out visit to a requester page goes to /login?next=<that page>,
 * so signing in comes back to it. Server Components can't see the URL, so the proxy writes the page
 * into a request header, always overwriting or removing whatever the browser sent, and
 * requirePageRequester checks the header again (prefetches skip the proxy). The page helpers read
 * cookies and headers through next/headers, stood in for here.
 */

const incoming = vi.hoisted(() => ({ cookies: new Map<string, string>(), headers: new Headers() }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (incoming.cookies.has(name) ? { name, value: incoming.cookies.get(name)! } : undefined) }),
  headers: async () => incoming.headers,
}));

const { requirePageRequester } = await import("@/app/_lib/session");
const { proxy, config: proxyConfig } = await import("@/proxy");
const { default: AppLayout } = await import("@/app/(app)/layout");
const { default: ReportPage } = await import("@/app/(app)/reports/[id]/page");

const DATE_ID = "0b6f6d1e-2a4b-4c8e-9a1f-1c2d3e4f5a6b";
const REPORT_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const REQUESTER_PAGES = ["/dashboard", "/dates/new", `/dates/${DATE_ID}`, "/reports", "/reports/all-time", `/reports/${REPORT_ID}`, "/settings"];

/** Values a browser could put in the header itself (a prefetch reaches the page without the proxy). */
const FORGED = [
  "https://evil.example",
  "//evil.example",
  "/\\evil.example",
  "/staff",
  "/staff/test",
  "/api/reports",
  "/r/abcdefghijklmnopqrstuv",
  "/onboarding",
  "/reports/../staff",
  `/dates/${DATE_ID}/link`,
  `/reports/${REPORT_ID.toUpperCase()}`,
  "/dashboard?next=//evil.example",
  "/dashboard/",
  `/reports/${REPORT_ID}${"0".repeat(40)}`,
  "",
];

/** Where a redirect() thrown by a Server Component goes (its digest is NEXT_REDIRECT;<type>;<url>;<status>;). */
async function redirectOf(rendering: Promise<unknown>): Promise<string> {
  try {
    await rendering;
  } catch (error) {
    const digest = (error as { digest?: unknown }).digest;
    if (typeof digest === "string" && digest.startsWith("NEXT_REDIRECT;")) return digest.split(";").slice(2, -2).join(";");
    throw error;
  }
  throw new Error("Expected a redirect");
}

function asked(path: string | null) {
  incoming.headers = new Headers(path === null ? {} : { [RETURN_PATH_HEADER]: path });
}

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
});
beforeEach(async () => {
  await t.reset();
  setAppContext(t.ctx);
});
afterEach(() => {
  incoming.cookies.clear();
  incoming.headers = new Headers();
});
afterAll(async () => {
  setAppContext(undefined);
  await t.close();
});

describe("requirePageRequester", () => {
  it("sends a signed-out visitor to /login?next= naming the page they asked for", async () => {
    for (const page of REQUESTER_PAGES) {
      asked(page);
      expect(await redirectOf(requirePageRequester()), page).toBe(`/login?next=${encodeURIComponent(page)}`);
    }
  });

  it("sends a signed-out visitor to plain /login when no page came with the request", async () => {
    asked(null);
    expect(await redirectOf(requirePageRequester())).toBe("/login");
  });

  it("checks the header again, so a forged one sends a signed-out visitor to plain /login", async () => {
    for (const value of FORGED) {
      asked(value);
      expect(await redirectOf(requirePageRequester()), JSON.stringify(value)).toBe("/login");
    }
  });

  it("lets a signed-in requester through, and still sends an unfinished account to onboarding, whatever the header says", async () => {
    const onboarded = await signedInRequester(t.ctx);
    incoming.cookies = new Map(Object.entries(onboarded.cookies));
    asked(`/reports/${REPORT_ID}`);
    await expect(requirePageRequester()).resolves.toMatchObject({ id: onboarded.user.id });

    const unfinished = await signedInRequester(t.ctx, { onboarded: false });
    incoming.cookies = new Map(Object.entries(unfinished.cookies));
    expect(await redirectOf(requirePageRequester())).toBe("/onboarding");
    // The onboarding page itself lets an unfinished account in.
    await expect(requirePageRequester({ onboarded: false })).resolves.toMatchObject({ id: unfinished.user.id });
  });

  it("gives the (app) layout's redirect, which races the page's, the same return path", async () => {
    asked("/settings");
    expect(await redirectOf(AppLayout({ children: null }))).toBe("/login?next=%2Fsettings");
  });

  it("brings a signed-out visit to a report, as from the report-ready email, through /login?next=", async () => {
    asked(`/reports/${REPORT_ID}`);
    expect(await redirectOf(ReportPage({ params: Promise.resolve({ id: REPORT_ID }) }))).toBe(`/login?next=%2Freports%2F${REPORT_ID}`);
  });
});

describe("the proxy", () => {
  /** What the page will see: the proxy's request-header override, as Next.js applies it. */
  function pageHeaders(response: Response) {
    const overridden = (response.headers.get("x-middleware-override-headers") ?? "").split(",");
    return {
      returnPath: response.headers.get(`x-middleware-request-${RETURN_PATH_HEADER}`),
      passesReturnPath: overridden.includes(RETURN_PATH_HEADER),
      nonce: response.headers.get("x-middleware-request-x-nonce"),
    };
  }

  function visit(path: string, headers: Record<string, string> = {}) {
    return pageHeaders(proxy(new NextRequest(`http://localhost:3000${path}`, { headers })));
  }

  it("tells every requester page which page it is", () => {
    for (const page of REQUESTER_PAGES) expect(visit(page), page).toMatchObject({ returnPath: page, passesReturnPath: true });
  });

  it("overwrites a header the browser sent with the page's own path", () => {
    expect(visit("/dashboard", { [RETURN_PATH_HEADER]: `/reports/${REPORT_ID}` })).toMatchObject({ returnPath: "/dashboard", passesReturnPath: true });
    expect(visit(`/dates/${DATE_ID}`, { [RETURN_PATH_HEADER]: "https://evil.example" })).toMatchObject({ returnPath: `/dates/${DATE_ID}` });
  });

  it("removes the header on every other page, even one the browser sent, so it never reaches the page", () => {
    const others = ["/", "/login", "/onboarding", "/auth/verify", "/staff", "/staff/test", "/r/abcdefghijklmnopqrstuv", `/dates/${DATE_ID}/link`, `/reports/${REPORT_ID.toUpperCase()}`, "/dashboard/", "/reports/%2e%2e/staff"];
    const sentByTheBrowser: Record<string, string>[] = [{}, { [RETURN_PATH_HEADER]: "/dashboard" }, { [RETURN_PATH_HEADER]: "//evil.example" }];
    for (const path of others) {
      for (const sent of sentByTheBrowser) {
        expect(visit(path, sent), `${path} ${JSON.stringify(sent)}`).toMatchObject({ returnPath: null, passesReturnPath: false });
      }
    }
  });

  it("ignores the query: the return path is the page alone", () => {
    expect(visit("/reports?next=//evil.example")).toMatchObject({ returnPath: "/reports" });
    expect(visit("/login?next=%2Fdashboard")).toMatchObject({ returnPath: null, passesReturnPath: false });
  });

  it("still gives every page its nonce and Content-Security-Policy", () => {
    const response = proxy(new NextRequest(`http://localhost:3000/reports/${REPORT_ID}`));
    expect(pageHeaders(response).nonce).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(response.headers.get("content-security-policy")).toContain(`'nonce-${pageHeaders(response).nonce}'`);
  });

  it("skips prefetches, which is why the page checks the header again", () => {
    expect(proxyConfig.matcher[0]!.missing).toEqual([
      { type: "header", key: "next-router-prefetch" },
      { type: "header", key: "purpose", value: "prefetch" },
    ]);
  });
});
