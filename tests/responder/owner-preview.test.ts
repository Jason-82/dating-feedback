import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DAY_MS } from "@/server/clock";
import { closeLink } from "@/server/responder/close";
import { prepareInterviewStart, prepareInterviewTurn } from "@/server/responder/claim";
import { OWNER_PREVIEW_MESSAGE } from "@/server/responder/link";
import { fileSafetyReport } from "@/server/responder/safety-form";
import { giveConsent, requireResponderSession } from "@/server/responder/session";
import { getResponderState } from "@/server/responder/state";
import { submitQuick } from "@/server/responder/quick";
import { makeUser } from "../helpers/fixtures";
import { createTestContext, type TestContext } from "../helpers/context";
import { CONSENT_UNDER_18, CONSENT_YES, consent, databaseText, errorOf, makeLink, QUICK, RATE_LIMIT_TABLE, resetTestState } from "./support";

// Stub the owner check's session lookup with a token -> requester map.
const owners = vi.hoisted(() => new Map<string, string>());
vi.mock("@/server/auth/sessions", () => ({
  SESSION_COOKIE: "sid",
  peekRequesterSession: async (_ctx: unknown, token: string | undefined) => {
    const id = token ? owners.get(token) : undefined;
    return id ? { id } : null;
  },
}));

/** Spec: the requester opens their own link in a browser where they're signed in: a preview, nothing saved. */
describe("owner preview", () => {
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

  const OWNER_SID = "owner-session-token";
  const refused = { code: "forbidden", message: OWNER_PREVIEW_MESSAGE };

  async function ownedLink() {
    const link = await makeLink(t.ctx);
    owners.set(OWNER_SID, link.requesterId);
    return link;
  }

  it("shows the owner a preview with no session", async () => {
    const link = await ownedLink();
    expect(await getResponderState(t.ctx, link.token, { ownerSessionToken: OWNER_SID })).toMatchObject({
      state: "live",
      firstName: "Alex",
      preview: true,
      session: null,
    });
  });

  it("refuses every write from the owner's browser and stores nothing", async () => {
    const link = await ownedLink();
    const device = { ownerSessionToken: OWNER_SID };
    // Each refused call still counts against the owner's budget on the link, as any caller's does
    // (rate-limit buckets); nothing else may change.
    const before = await databaseText(t.ctx.db, { except: [RATE_LIMIT_TABLE] });

    expect(await errorOf(giveConsent(t.ctx, link.token, CONSENT_YES, device))).toEqual(refused);
    expect(await errorOf(giveConsent(t.ctx, link.token, CONSENT_UNDER_18, device))).toEqual(refused);
    expect(await errorOf(requireResponderSession(t.ctx, link.token, device))).toEqual(refused);
    expect(await errorOf(submitQuick(t.ctx, link.token, device, QUICK))).toEqual(refused);
    expect(await errorOf(prepareInterviewStart(t.ctx, link.token, device))).toEqual(refused);
    expect(await errorOf(prepareInterviewTurn(t.ctx, link.token, device))).toEqual(refused);
    expect(await errorOf(closeLink(t.ctx, link.token, device, "stop"))).toEqual(refused);
    expect(await errorOf(closeLink(t.ctx, link.token, device, "wrong_person"))).toEqual(refused);
    expect(await errorOf(fileSafetyReport(t.ctx, link.token, device, { category: "other", details: "test" }))).toEqual(refused);

    expect(await databaseText(t.ctx.db, { except: [RATE_LIMIT_TABLE] })).toEqual(before);
    expect(await databaseText(t.ctx.db)).not.toContain(OWNER_SID);
  });

  it("refuses the owner even with a resume cookie from before they signed in", async () => {
    const link = await ownedLink();
    const resumeToken = await consent(t.ctx, link.token);
    await submitQuick(t.ctx, link.token, { resumeToken }, QUICK);
    const device = { resumeToken, ownerSessionToken: OWNER_SID };
    expect(await getResponderState(t.ctx, link.token, device)).toMatchObject({ preview: true, session: null });
    expect(await errorOf(closeLink(t.ctx, link.token, device, "wrong_person"))).toEqual(refused);
  });

  it("refuses the owner's safety report on an expired or closed link too", async () => {
    const link = await ownedLink();
    t.clock.advance(8 * DAY_MS);
    expect(await getResponderState(t.ctx, link.token, { ownerSessionToken: OWNER_SID })).toEqual({ state: "expired" });
    expect(await errorOf(fileSafetyReport(t.ctx, link.token, { ownerSessionToken: OWNER_SID }, { category: "other" }))).toEqual(refused);
  });

  it("treats another requester's session, or an unknown one, as an ordinary device", async () => {
    const link = await ownedLink();
    const someoneElse = await makeUser(t.ctx);
    owners.set("other-session", someoneElse.id);
    for (const ownerSessionToken of ["other-session", "unknown-session"]) {
      expect(await getResponderState(t.ctx, link.token, { ownerSessionToken })).toMatchObject({ preview: false, session: null });
      const outcome = await giveConsent(t.ctx, link.token, CONSENT_YES, { ownerSessionToken });
      expect(outcome.result).toEqual({ ok: true });
      await submitQuick(t.ctx, link.token, { ownerSessionToken, resumeToken: outcome.resume!.token }, QUICK);
    }
  });

  it("shows the same preview before and after someone answered", async () => {
    const link = await ownedLink();
    const before = await getResponderState(t.ctx, link.token, { ownerSessionToken: OWNER_SID });
    const resumeToken = await consent(t.ctx, link.token);
    await submitQuick(t.ctx, link.token, { resumeToken }, QUICK);
    await fileSafetyReport(t.ctx, link.token, {}, { category: "felt_unsafe" });
    expect(await getResponderState(t.ctx, link.token, { ownerSessionToken: OWNER_SID })).toEqual(before);
  });
});
