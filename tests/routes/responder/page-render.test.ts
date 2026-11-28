import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { RESPONDER_LIMITS, resumeCookieName } from "@/server/responder";
import {
  AGE_CONFIRMATION,
  CHOICE_CHAT,
  CHOICE_QUICK,
  CLOSE_STOP,
  CLOSE_WRONG_PERSON,
  CLOSED_PAGE_TEXT,
  consentBullets,
  DATA_NOTE,
  EXPIRED_PAGE_TEXT,
  interviewOpening,
  landingHeadline,
  OWNER_PREVIEW_BANNER,
  QUICK_THANKS_INTERVIEW_OFFER,
  REPORT_SAFETY,
  safetyLinkSubtext,
  THANK_YOU,
} from "@/lib/copy";
import { createTestContext, type TestContext } from "../../helpers/context";
import { useContextForRoutes } from "../../helpers/http";
import { callResponder, Device, makeLink, ownerCookies, QUICK, resetAll } from "./support";

// The pages read cookies through next/headers and the flow refreshes through next/navigation;
// outside a Next.js server both are stood in for. Everything else is the real code.
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));

const { default: ResponderPage } = await import("@/app/r/[token]/page");
const { default: ResponderPreviewPage } = await import("@/app/r/preview/page");

/** The page's HTML, as the server would send it, with React's comment markers removed. */
async function render(page: Promise<ReactElement>): Promise<string> {
  return renderToString(await page).replace(/<!-- -->/g, "");
}

/** Text with markup and entities flattened, for phrase checks. */
function textOf(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

const pageFor = (token: string) => ResponderPage({ params: Promise.resolve({ token }) });

describe("the responder pages, rendered on the server", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
    useContextForRoutes(t.ctx);
  });
  beforeEach(async () => {
    await resetAll(t);
    jar.clear();
  });
  afterAll(async () => {
    await t.close();
  });

  it("shows a fresh device the landing: headline, who sees what, the deadline, 18+ and the choice", async () => {
    const link = await makeLink(t);
    const html = await render(pageFor(link.token));
    const text = textOf(html);
    expect(text).toContain(landingHeadline("Alex", "Oct 30", "single_date"));
    for (const bullet of consentBullets("Alex")) expect(text).toContain(bullet);
    expect(text).toContain(DATA_NOTE);
    expect(text).toContain("This link works until November 9.");
    expect(text).toContain(AGE_CONFIRMATION);
    for (const choice of [CHOICE_QUICK, CHOICE_CHAT]) {
      expect(text).toContain(choice.title);
      expect(text).toContain(choice.subtitle);
    }
    for (const always of [CLOSE_WRONG_PERSON, CLOSE_STOP, REPORT_SAFETY, safetyLinkSubtext("Alex")]) expect(text).toContain(always);
    expect(text).not.toContain(OWNER_PREVIEW_BANNER);
  });

  it("never renders inline styles or scripts (the CSP allows neither)", async () => {
    const link = await makeLink(t);
    const device = new Device(link.token);
    await device.consent();
    await device.call("interview");
    jar.set(resumeCookieName(link.token), device.resumeCookie!);
    const pages = [await render(pageFor(link.token)), await render(ResponderPreviewPage({ searchParams: Promise.resolve({}) }))];
    jar.clear();
    pages.push(await render(pageFor(link.token)), await render(pageFor("unknown")));
    for (const html of pages) {
      expect(html).not.toMatch(/\sstyle=/);
      expect(html).not.toMatch(/<script/);
    }
  });

  it("uses the ending's wording for a link made for an ending", async () => {
    const link = await makeLink(t, { context: "ended_after_dates" });
    expect(textOf(await render(pageFor(link.token)))).toContain("Alex asked for anonymous feedback on your dates.");
  });

  it("renders a fresh device's page the same whatever another device did on the link", async () => {
    const link = await makeLink(t);
    const before = await render(pageFor(link.token));
    const other = new Device(link.token);
    await other.consent();
    await other.call("quick", QUICK);
    await other.call("interview");
    await other.call("end");
    expect(await render(pageFor(link.token))).toBe(before);
  });

  it("takes a returning device back to where it was: the offer after the quick option, the chat, the final thanks", async () => {
    const link = await makeLink(t);
    const device = new Device(link.token);
    await device.consent();
    jar.set(resumeCookieName(link.token), device.resumeCookie!);
    expect(textOf(await render(pageFor(link.token)))).toContain(CHOICE_QUICK.subtitle);

    await device.call("quick", QUICK);
    const offer = textOf(await render(pageFor(link.token)));
    expect(offer).toContain(THANK_YOU);
    expect(offer).toContain(QUICK_THANKS_INTERVIEW_OFFER);

    await device.call("interview");
    const chat = textOf(await render(pageFor(link.token)));
    expect(chat).toContain(interviewOpening("Alex", "single_date"));
    expect(chat).toContain("What was the best part of the date?");

    await device.call("end");
    const done = textOf(await render(pageFor(link.token)));
    expect(done).toContain(THANK_YOU);
    expect(done).not.toContain(QUICK_THANKS_INTERVIEW_OFFER);
  });

  it("shows expired and closed links their message and the safety link, with nothing about the requester", async () => {
    const expired = await makeLink(t, { createdAt: new Date(t.clock.now().getTime() - 8 * 24 * 3600 * 1000) });
    const stopped = await makeLink(t, { status: "stopped" });
    const expiredText = textOf(await render(pageFor(expired.token)));
    expect(expiredText).toContain(EXPIRED_PAGE_TEXT);
    expect(expiredText).toContain(REPORT_SAFETY);
    for (const token of [stopped.token, "not-a-real-token"]) {
      const text = textOf(await render(pageFor(token)));
      expect(text).toContain(CLOSED_PAGE_TEXT);
      expect(text).toContain(REPORT_SAFETY);
      expect(text).not.toContain("Alex");
    }
    expect(await render(pageFor("not-a-real-token"))).toBe(await render(pageFor(stopped.token)));
  });

  it("shows the owner's own browser the preview banner and the plain landing", async () => {
    const link = await makeLink(t);
    const owner = await ownerCookies(t, link);
    for (const [name, value] of Object.entries(owner)) jar.set(name, value);
    const text = textOf(await render(pageFor(link.token)));
    expect(text).toContain(OWNER_PREVIEW_BANNER);
    expect(text).toContain(landingHeadline("Alex", "Oct 30", "single_date"));
  });

  it("shows a plain retry page when the link is over its rate limit", async () => {
    const link = await makeLink(t);
    for (let i = 0; i < RESPONDER_LIMITS.callsPerLinkPerMinute; i += 1) await callResponder("state", link.token);
    const html = await render(pageFor(link.token));
    expect(textOf(html)).toContain("Too many requests. Please wait a moment and try again.");
    expect(html).toContain(`href="/r/${link.token}"`);
  });

  it("previews the flow with demo data and no token, for either context", async () => {
    const single = textOf(await render(ResponderPreviewPage({ searchParams: Promise.resolve({ context: "single_date" }) })));
    expect(single).toContain(OWNER_PREVIEW_BANNER);
    expect(single).toContain(landingHeadline("Alex", "Nov 2", "single_date"));
    expect(single).toContain("This link works until November 9.");

    const ending = textOf(await render(ResponderPreviewPage({ searchParams: Promise.resolve({ context: "ended_after_dates" }) })));
    expect(ending).toContain(landingHeadline("Alex", "Nov 2", "ended_after_dates"));
    const fallback = textOf(await render(ResponderPreviewPage({ searchParams: Promise.resolve({ context: ["x", "y"] }) })));
    expect(fallback).toContain(landingHeadline("Alex", "Nov 2", "single_date"));
  });
});
