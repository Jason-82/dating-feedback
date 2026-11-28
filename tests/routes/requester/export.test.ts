import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { ReportContent } from "@/lib/contracts";
import { GET as exportRoute } from "@/app/api/account/export/route";
import { exportAccount } from "@/server/account/export";
import { addDays } from "@/server/clock";
import { allTimeViews, interviews, reports, requesterEvents, responses, safetyReports, themeItems } from "@/server/db/schema";
import { createTestContext, type TestContext } from "../../helpers/context";
import { makeDate, makeRequest, makeResponderSession, makeResponse } from "../../helpers/fixtures";
import { callRoute, useContextForRoutes } from "../../helpers/http";
import { keysDeep, SIGN_IN_ERROR, signedInRequester } from "./support";

const NOW = "2026-12-02T12:00:00.000Z";
const TRANSCRIPT = "She checked her phone the whole time at the noodle bar";
const PARAPHRASE = "Distracted by phone at dinner";
const SAFETY_DETAILS = "Kept messaging after I asked him to stop";

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext({ now: NOW });
  useContextForRoutes(t.ctx);
});
beforeEach(async () => {
  await t.reset(NOW);
});
afterAll(async () => {
  await t.close();
});

/** Every key the export may hold, at any depth: the account, the date log, link statuses, reports. */
const EXPORT_KEYS = new Set([
  ...["exportedAt", "account", "dates", "reports", "allTime"],
  ...["email", "firstName", "pronoun", "timeZone", "plan", "status", "createdAt", "onboardedAt"],
  ...["label", "dateOfDate", "metVia", "outcome", "displayOutcome", "askedOn", "link", "templateId"],
  ...["period", "nResponses", "releasedAt", "content", "rating", "newInfo", "updatedAt"],
  ...["version", "sections", "works", "workOn", "fit", "other", "code", "polarity", "kind", "line", "stage", "stageLabel", "count", "of"],
  ...["interestChanged", "notShown", "total", "fixable"],
]);

function reportContent(period: string): ReportContent {
  return {
    version: 1,
    period,
    nResponses: 3,
    sections: {
      works: [{ code: "positive.easy_to_talk_to", polarity: "positive", kind: "fixable", line: "Easy to talk to", stage: null, stageLabel: null, count: 2, of: 3 }],
      workOn: [],
      fit: [],
      other: [],
    },
    interestChanged: [],
    notShown: { total: 0, fixable: 0, fit: 0 },
  };
}

/** A requester whose answered link has everything a responder can leave behind, plus a released report. */
async function seedAnsweredAccount() {
  const signedIn = await signedInRequester(t.ctx);
  const userId = signedIn.user.id;
  const now = t.clock.now();
  const date = await makeDate(t.ctx, userId, { label: "Casey, Nov 20", outcome: "no", dateOfDate: "2026-11-20" });
  const link = await makeRequest(t.ctx, date, { createdAt: addDays(now, -5) });
  const device = await makeResponderSession(t.ctx, link.id);
  const response = await makeResponse(t.ctx, link, {
    items: [{ code: "conversation.work_talk", polarity: "negative", source: "interview", stage: "during" }],
    turningPointStage: "during",
  });
  await t.ctx.db.update(responses).set({ responderSessionId: device.id }).where(eq(responses.id, response.id));
  await t.ctx.db
    .update(interviews)
    .set({ transcriptEnc: t.ctx.crypto.encryptJson([{ role: "responder", text: TRANSCRIPT }], { table: "interviews", column: "transcript", id: response.interviewId! }) })
    .where(eq(interviews.id, response.interviewId!));
  const [item] = await t.ctx.db.select().from(themeItems).where(eq(themeItems.responseId, response.id));
  await t.ctx.db
    .update(themeItems)
    .set({ paraphraseEnc: t.ctx.crypto.encrypt(PARAPHRASE, { table: "theme_items", column: "paraphrase", id: item!.id }), paraphrasePurgeAfter: addDays(now, 90) })
    .where(eq(themeItems.id, item!.id));
  const safetyId = randomUUID();
  await t.ctx.db.insert(safetyReports).values({
    id: safetyId,
    requestId: link.id,
    userId,
    source: "form",
    category: "felt_unsafe",
    detailsEnc: t.ctx.crypto.encrypt(SAFETY_DETAILS, { table: "safety_reports", column: "details", id: safetyId }),
    status: "open",
    createdAt: now,
    contentPurgeAfter: addDays(now, 90),
  });
  await t.ctx.db.insert(requesterEvents).values({ id: randomUUID(), userId, kind: "fast_answer", createdAt: now });
  const reportId = randomUUID();
  await t.ctx.db.insert(reports).values({ id: reportId, userId, period: "2026-12", nResponses: 3, content: reportContent("2026-12"), releasedAt: now });
  await t.ctx.db.insert(allTimeViews).values({ userId, nResponses: 3, content: reportContent("all-time"), updatedAt: now });

  return {
    ...signedIn,
    never: [
      link.token,
      link.tokenHash,
      device.resumeToken,
      device.resumeTokenHash,
      link.id,
      response.id,
      response.interviewId!,
      item!.id,
      device.id,
      safetyId,
      reportId,
      date.id,
      "conversation.work_talk",
      "fast_answer",
      "felt_unsafe",
      TRANSCRIPT,
      PARAPHRASE,
      SAFETY_DETAILS,
    ],
  };
}

describe("GET /api/account/export", () => {
  it("refuses without a session", async () => {
    const res = await callRoute(exportRoute, { path: "/api/account/export" });
    expect(res.status).toBe(401);
    expect(res.json).toEqual(SIGN_IN_ERROR);
    expect(res.headers.get("content-disposition")).toBeNull();
  });

  it("downloads the requester's own data as a JSON attachment", async () => {
    const { user, cookies } = await seedAnsweredAccount();
    const res = await callRoute(exportRoute, { path: "/api/account/export", cookies });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="date-feedback-export.json"');
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(res.headers.get("cache-control")).toBe("no-store");

    expect(res.json).toEqual(await exportAccount(t.ctx, user.id));
    expect(res.json.account.email).toBe(user.email);
    expect(res.json.dates).toEqual([
      expect.objectContaining({ label: "Casey, Nov 20", outcome: "no", link: { status: "live", createdAt: expect.any(String), templateId: "after_no" } }),
    ]);
    expect(res.json.reports).toHaveLength(1);
    expect(res.json.allTime).toMatchObject({ nResponses: 3 });
  });

  it("holds nothing a responder sent, and no ids, tokens or event kinds", async () => {
    const { cookies, never } = await seedAnsweredAccount();
    const res = await callRoute(exportRoute, { path: "/api/account/export", cookies });
    for (const secret of never) expect(res.text, secret).not.toContain(secret);
    for (const key of keysDeep(res.json)) expect(EXPORT_KEYS.has(key), key).toBe(true);
  });

  it("holds only the signed-in requester's data", async () => {
    const other = await seedAnsweredAccount();
    const me = await signedInRequester(t.ctx);
    const res = await callRoute(exportRoute, { path: "/api/account/export", cookies: me.cookies });
    expect(res.json).toMatchObject({ account: { email: me.user.email }, dates: [], reports: [], allTime: null });
    expect(res.text).not.toContain(other.user.email);
    expect(res.text).not.toContain("Casey");
  });
});
