import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { responses, safetyReports, themeItems } from "@/server/db/schema";
import { closeLink, type CloseReason } from "@/server/responder/close";
import { prepareInterviewStart } from "@/server/responder/claim";
import { resolveLink } from "@/server/responder/link";
import { fileSafetyReport } from "@/server/responder/safety-form";
import { consentCookies, giveConsent, resumeCookieName } from "@/server/responder/session";
import { getResponderState } from "@/server/responder/state";
import { submitQuick } from "@/server/responder/quick";
import { randomToken, LINK_TOKEN_BYTES } from "@/server/crypto/tokens";
import { createTestContext, type TestContext } from "../helpers/context";
import {
  CONSENT_UNDER_18,
  CONSENT_YES,
  consent,
  errorOf,
  insertInterview,
  linkStatus,
  makeLink,
  QUICK,
  sampleTranscript,
  type TestLink,
  resetTestState,
} from "./support";

// Stub the owner check's session lookup with a token -> requester map.
const owners = vi.hoisted(() => new Map<string, string>());
vi.mock("@/server/auth/sessions", () => ({
  SESSION_COOKIE: "sid",
  peekRequesterSession: async (_ctx: unknown, token: string | undefined) => {
    const id = token ? owners.get(token) : undefined;
    return id ? { id } : null;
  },
}));

/**
 * THE core privacy rule: the requester holds the link and can open it on any device, so a device
 * without that link's resume cookie must see and experience exactly the same thing whatever has
 * happened on the link. Each scenario below happens on its own link (same first name, date and
 * creation time), then a fresh device walks the whole flow; every observation must equal the one
 * from a link nobody touched.
 */
describe("opening a live link on a new device looks and behaves the same whether or not anyone has answered", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await resetTestState(t);
    owners.clear();
  });
  afterAll(async () => {
    await t.close();
  });

  interface Scenario {
    name: string;
    /** What another device does on the link first. */
    apply(link: TestLink): Promise<void>;
    /** Proves the scenario really happened, so the comparison can't pass vacuously. */
    check(link: TestLink): Promise<void>;
  }

  const otherDeviceSignals = { rbCookie: "b".repeat(22), ip: "203.0.113.7" };

  const scenarios: Scenario[] = [
    {
      name: "(a) another device only confirmed 18+",
      apply: async (link) => {
        await consent(t.ctx, link.token);
      },
      check: async (link) => {
        expect(await pooledResponse(link)).toBeUndefined();
      },
    },
    {
      name: "(b) another device sent the quick option",
      apply: async (link) => {
        const resumeToken = await consent(t.ctx, link.token);
        await submitQuick(t.ctx, link.token, { resumeToken, ...otherDeviceSignals }, QUICK);
      },
      check: async (link) => {
        const pooled = await pooledResponse(link);
        expect(pooled?.completedAt).not.toBeNull();
        expect(await t.ctx.db.select().from(themeItems).where(eq(themeItems.responseId, pooled!.id))).toHaveLength(4);
      },
    },
    {
      name: "(c) another device has an interview in progress",
      apply: async (link) => {
        const resumeToken = await consent(t.ctx, link.token);
        const { responseId } = await prepareInterviewStart(t.ctx, link.token, { resumeToken, ...otherDeviceSignals });
        await insertInterview(t.ctx, link, responseId, { transcript: sampleTranscript(t.clock.now()) });
      },
      check: async (link) => {
        expect(await pooledResponse(link)).toBeDefined();
      },
    },
    {
      name: "(c) another device finished an interview",
      apply: async (link) => {
        const resumeToken = await consent(t.ctx, link.token);
        await submitQuick(t.ctx, link.token, { resumeToken }, QUICK);
        const { responseId } = await prepareInterviewStart(t.ctx, link.token, { resumeToken });
        await insertInterview(t.ctx, link, responseId, { ended: true, transcript: sampleTranscript(t.clock.now()) });
      },
      check: async (link) => {
        expect(await pooledResponse(link)).toBeDefined();
      },
    },
    {
      name: "(d) another device said it is under 18",
      apply: async (link) => {
        await giveConsent(t.ctx, link.token, CONSENT_UNDER_18, {});
      },
      check: async (link) => {
        expect(await pooledResponse(link)).toBeUndefined();
      },
    },
    {
      name: "(d) another device answered, then said it is under 18",
      apply: async (link) => {
        const resumeToken = await consent(t.ctx, link.token);
        await submitQuick(t.ctx, link.token, { resumeToken }, QUICK);
        await giveConsent(t.ctx, link.token, CONSENT_UNDER_18, { resumeToken });
      },
      check: async (link) => {
        expect(await pooledResponse(link)).toBeUndefined();
      },
    },
    {
      name: "(e) another device filed a safety report",
      apply: async (link) => {
        await fileSafetyReport(t.ctx, link.token, {}, { category: "felt_unsafe", details: "Something happened." });
      },
      check: async (link) => {
        expect(await t.ctx.db.select().from(safetyReports).where(eq(safetyReports.requestId, link.requestId))).toHaveLength(1);
        expect((await pooledResponse(link))?.excludedReason).toBe("safety");
      },
    },
    {
      name: "(e) another device answered, then filed a safety report",
      apply: async (link) => {
        const resumeToken = await consent(t.ctx, link.token);
        await submitQuick(t.ctx, link.token, { resumeToken }, QUICK);
        await fileSafetyReport(t.ctx, link.token, { resumeToken }, { category: "pressure_or_coercion" });
      },
      check: async (link) => {
        expect((await pooledResponse(link))?.excludedReason).toBe("safety");
      },
    },
  ];

  async function pooledResponse(link: TestLink) {
    const [row] = await t.ctx.db
      .select()
      .from(responses)
      .where(and(eq(responses.requestId, link.requestId), eq(responses.isShadow, false)));
    return row;
  }

  /** Everything a fresh device can see or experience, from landing to closing the link. */
  async function observeFreshDevice(link: TestLink, closeReason: CloseReason) {
    const { ctx } = t;
    const token = link.token;
    const landing = await getResponderState(ctx, token);
    const underAge = await giveConsent(ctx, token, CONSENT_UNDER_18, {});
    const consented = await giveConsent(ctx, token, CONSENT_YES, {});
    const resumeToken = consented.resume!.token;
    const cookies = consentCookies(ctx, token, consented, undefined).map((cookie) =>
      cookie.replace(resumeCookieName(token), "rs_LINK").replace(resumeToken, "RESUME").replace(/^rb=[^;]+/, "rb=RANDOM"),
    );
    const afterConsent = await getResponderState(ctx, token, { resumeToken });
    const consentAgain = await giveConsent(ctx, token, CONSENT_YES, { resumeToken });
    const quickRefused = await errorOf(submitQuick(ctx, token, { resumeToken }, { ...QUICK, worked: ["no.such_code"] }));
    const quick = await submitQuick(ctx, token, { resumeToken }, QUICK);
    const afterQuick = await getResponderState(ctx, token, { resumeToken });
    const quickAgain = await errorOf(submitQuick(ctx, token, { resumeToken }, QUICK));

    const secondDevice = await consent(ctx, token);
    const interview = await prepareInterviewStart(ctx, token, { resumeToken: secondDevice });
    // Ids differ from link to link by construction; isShadow is internal and never reaches the device.
    const { responseId: _responseId, requestId: _requestId, userId: _userId, ...interviewParticipants } = interview.participants;

    const close = await closeLink(ctx, token, { resumeToken }, closeReason);
    const afterClose = await getResponderState(ctx, token, { resumeToken });
    const freshAfterClose = await getResponderState(ctx, token);
    const writeAfterClose = await errorOf(giveConsent(ctx, token, CONSENT_YES, {}));
    const stored = await linkStatus(ctx, link.requestId);

    return {
      landing,
      underAge,
      consent: { result: consented.result, sessionEnded: consented.sessionEnded, expiresAt: consented.resume!.expiresAt.toISOString() },
      cookies,
      afterConsent,
      consentAgain,
      quickRefused,
      quick,
      afterQuick,
      quickAgain,
      interviewParticipants,
      close,
      afterClose,
      freshAfterClose,
      writeAfterClose,
      statusAfterClose: stored.status,
    };
  }

  for (const closeReason of ["wrong_person", "stop"] as const) {
    it(`matches a link nobody touched, in every scenario (closing with ${closeReason})`, async () => {
      const untouched = await makeLink(t.ctx);
      const baseline = await observeFreshDevice(untouched, closeReason);

      // The baseline itself is the normal flow.
      expect(baseline.landing).toMatchObject({ state: "live", preview: false, session: null });
      expect(baseline.afterQuick).toMatchObject({ state: "live", session: { quickSubmitted: true, interview: "none" } });
      expect(baseline.quickAgain?.code).toBe("conflict");
      expect(baseline.freshAfterClose).toEqual({ state: "closed" });

      for (const scenario of scenarios) {
        const link = await makeLink(t.ctx);
        await scenario.apply(link);
        await scenario.check(link);
        // Nothing a responder does closes the link.
        expect(await linkStatus(t.ctx, link.requestId), scenario.name).toEqual({ status: "live", closedAt: null });
        expect(await observeFreshDevice(link, closeReason), scenario.name).toEqual(baseline);
      }
    });
  }

  it("shows the owner's preview the same way in every scenario", async () => {
    async function observeOwner(link: TestLink) {
      const sid = `sid-${link.requesterId}`;
      owners.set(sid, link.requesterId);
      const device = { ownerSessionToken: sid };
      return {
        landing: await getResponderState(t.ctx, link.token, device),
        consent: await errorOf(giveConsent(t.ctx, link.token, CONSENT_YES, device)),
        quick: await errorOf(submitQuick(t.ctx, link.token, device, QUICK)),
        interview: await errorOf(prepareInterviewStart(t.ctx, link.token, device)),
        safety: await errorOf(fileSafetyReport(t.ctx, link.token, device, { category: "other" })),
        stop: await errorOf(closeLink(t.ctx, link.token, device, "stop")),
        wrongPerson: await errorOf(closeLink(t.ctx, link.token, device, "wrong_person")),
      };
    }

    const baseline = await observeOwner(await makeLink(t.ctx));
    expect(baseline.landing).toMatchObject({ state: "live", preview: true, session: null });
    expect(baseline.quick?.code).toBe("forbidden");

    for (const scenario of scenarios) {
      const link = await makeLink(t.ctx);
      await scenario.apply(link);
      expect(await observeOwner(link), scenario.name).toEqual(baseline);
    }
  });
});

describe("unknown tokens look like closed links", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await resetTestState(t);
  });
  afterAll(async () => {
    await t.close();
  });

  async function observe(token: string) {
    const { ctx } = t;
    return {
      state: await getResponderState(ctx, token),
      consent: await errorOf(giveConsent(ctx, token, CONSENT_YES, {})),
      quick: await errorOf(submitQuick(ctx, token, {}, QUICK)),
      interview: await errorOf(prepareInterviewStart(ctx, token, {})),
      stop: await errorOf(closeLink(ctx, token, {}, "stop")),
      wrongPerson: await errorOf(closeLink(ctx, token, {}, "wrong_person")),
    };
  }

  it("answers an unknown or malformed token exactly as it answers a closed link", async () => {
    const stopped = await makeLink(t.ctx, { status: "stopped" });
    const closed = await observe(stopped.token);
    expect(closed.state).toEqual({ state: "closed" });
    expect(closed.consent).toEqual({ code: "gone", message: "This link is no longer active.", details: { state: "closed" } });

    for (const token of [randomToken(LINK_TOKEN_BYTES), "not-a-token", "", `${randomToken(LINK_TOKEN_BYTES)}x`, "../../etc"]) {
      expect(await observe(token), token).toEqual(closed);
    }
  });

  it("resolves an unknown token as closed, with no link record", async () => {
    expect(await resolveLink(t.ctx, randomToken(LINK_TOKEN_BYTES))).toEqual({ status: "closed", link: null });
    const live = await makeLink(t.ctx);
    expect((await resolveLink(t.ctx, live.token)).status).toBe("live");
  });
});
