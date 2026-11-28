import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { DAY_MS } from "@/server/clock";
import { randomToken, LINK_TOKEN_BYTES } from "@/server/crypto/tokens";
import { dates, moderationFlags, responses, safetyReports, themeItems } from "@/server/db/schema";
import { fileSafetyReport } from "@/server/responder/safety-form";
import { submitQuick } from "@/server/responder/quick";
import { getResponderState } from "@/server/responder/state";
import type { SafetyBody } from "@/lib/contracts";
import type { z } from "zod";
import { createTestContext, type TestContext } from "../helpers/context";
import { consent, errorOf, linkStatus, makeLink, QUICK, resetTestState, type TestLink } from "./support";

// The auth module is built in parallel; nothing here signs in, so its session lookup is stubbed out.
vi.mock("@/server/auth/sessions", () => ({ SESSION_COOKIE: "sid", getUserForSession: async () => null }));

describe("the safety form", () => {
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

  const REPORT: z.infer<typeof SafetyBody> = { category: "pressure_or_coercion", details: "  He kept pushing after I said no.  " };

  async function pooled(link: TestLink) {
    const [row] = await t.ctx.db
      .select()
      .from(responses)
      .where(and(eq(responses.requestId, link.requestId), eq(responses.isShadow, false)));
    return row;
  }

  it("files a moderation-only report with the details encrypted", async () => {
    const link = await makeLink(t.ctx);
    expect(await fileSafetyReport(t.ctx, link.token, {}, REPORT)).toEqual({ ok: true });

    const [report] = await t.ctx.db.select().from(safetyReports);
    expect(report).toMatchObject({
      requestId: link.requestId,
      userId: link.requesterId,
      source: "form",
      category: "pressure_or_coercion",
      status: "open",
    });
    expect(report!.detailsEnc).not.toContain("pushing");
    expect(t.ctx.crypto.decrypt(report!.detailsEnc!, { table: "safety_reports", column: "details", id: report!.id })).toBe(
      "He kept pushing after I said no.",
    );
    const flags = await t.ctx.db.select().from(moderationFlags).where(eq(moderationFlags.userId, link.requesterId));
    expect(flags.map((f) => f.reason)).toEqual(["safety_report"]);
    expect(JSON.stringify(t.logger.entries)).not.toContain("pushing");
  });

  it("keeps the link's pooled response out of every report, and leaves the link as it was", async () => {
    const link = await makeLink(t.ctx);
    const resumeToken = await consent(t.ctx, link.token);
    await submitQuick(t.ctx, link.token, { resumeToken }, QUICK);
    const stateBefore = await getResponderState(t.ctx, link.token);
    const deviceBefore = await getResponderState(t.ctx, link.token, { resumeToken });

    await fileSafetyReport(t.ctx, link.token, { resumeToken }, { category: "felt_unsafe" });

    expect(await pooled(link)).toMatchObject({ excludedReason: "safety", safetyFlag: true, completedAt: null });
    expect(await t.ctx.db.select().from(themeItems)).toHaveLength(0);
    expect(await linkStatus(t.ctx, link.requestId)).toEqual({ status: "live", closedAt: null });
    expect(await getResponderState(t.ctx, link.token)).toEqual(stateBefore);
    expect(await getResponderState(t.ctx, link.token, { resumeToken })).toEqual(deviceBefore);
  });

  it("excludes the link before anyone answered, so nothing sent later is pooled", async () => {
    const link = await makeLink(t.ctx);
    await fileSafetyReport(t.ctx, link.token, {}, { category: "threats" });
    expect(await pooled(link)).toMatchObject({ excludedReason: "safety", responderSessionId: null });

    const resumeToken = await consent(t.ctx, link.token);
    await submitQuick(t.ctx, link.token, { resumeToken }, QUICK);
    // The device's taps are kept for its own screens but never pooled.
    const all = await t.ctx.db.select().from(responses);
    expect(all.filter((r) => r.completedAt !== null)).toHaveLength(0);
    expect(all.filter((r) => !r.isShadow && r.excludedReason === null)).toHaveLength(0);
  });

  it("keeps an earlier exclusion reason", async () => {
    const link = await makeLink(t.ctx);
    const resumeToken = await consent(t.ctx, link.token);
    await submitQuick(t.ctx, link.token, { resumeToken }, QUICK);
    await t.ctx.db.update(responses).set({ excludedReason: "minor", minorFlag: true }).where(eq(responses.requestId, link.requestId));
    await fileSafetyReport(t.ctx, link.token, {}, { category: "other" });
    expect(await pooled(link)).toMatchObject({ excludedReason: "minor", minorFlag: true });
    expect(await t.ctx.db.select().from(safetyReports)).toHaveLength(1);
  });

  it("works on expired and closed links while the token exists", async () => {
    const expired = await makeLink(t.ctx);
    const stopped = await makeLink(t.ctx, { status: "stopped" });
    const withdrawn = await makeLink(t.ctx);
    await t.ctx.db.delete(dates).where(eq(dates.id, withdrawn.dateId));
    t.clock.advance(8 * DAY_MS);

    for (const link of [expired, stopped, withdrawn]) {
      expect(await fileSafetyReport(t.ctx, link.token, {}, { category: "stalking_or_unwanted_contact" })).toEqual({ ok: true });
      expect((await pooled(link))?.excludedReason).toBe("safety");
    }
    expect((await linkStatus(t.ctx, stopped.requestId)).status).toBe("stopped");
    expect((await linkStatus(t.ctx, expired.requestId)).status).toBe("live");
    expect(await t.ctx.db.select().from(safetyReports)).toHaveLength(3);
  });

  it("says not found for an unknown or malformed token", async () => {
    for (const token of [randomToken(LINK_TOKEN_BYTES), "nope"]) {
      expect(await errorOf(fileSafetyReport(t.ctx, token, {}, REPORT))).toEqual({ code: "not_found", message: "This link doesn't exist." });
    }
    expect(await t.ctx.db.select().from(safetyReports)).toHaveLength(0);
  });

  it("refuses a body without a valid category and names no content", async () => {
    const link = await makeLink(t.ctx);
    const error = await errorOf(fileSafetyReport(t.ctx, link.token, {}, { category: "made_up", details: "secret words" } as never));
    expect(error).toMatchObject({ code: "bad_request" });
    expect(error?.message).not.toContain("secret");
    expect(await t.ctx.db.select().from(safetyReports)).toHaveLength(0);
  });
});
