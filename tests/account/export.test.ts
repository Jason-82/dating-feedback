import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { addDays } from "@/server/clock";
import { reports, users } from "@/server/db/schema";
import { exportAccount, type AccountExport } from "@/server/account/export";
import { isAppError } from "@/server/errors";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeDate, makeRequest, makeStaff, makeUser } from "../helpers/fixtures";
import { reportContent, seedAccount, type SeededAccount } from "./support";

/**
 * Every key an export may contain, at any depth (CLAUDE.md invariant 1: no responses, theme items,
 * transcripts or per-response data). The report content keys are ReportContent's (src/lib/contracts.ts).
 */
const ALLOWED_KEYS = new Set([
  // top level
  "exportedAt",
  "account",
  "dates",
  "reports",
  "allTime",
  // account
  "email",
  "firstName",
  "pronoun",
  "timeZone",
  "plan",
  "status",
  "createdAt",
  "onboardedAt",
  // the date log and each link's dashboard status
  "label",
  "dateOfDate",
  "metVia",
  "outcome",
  "displayOutcome",
  "askedOn",
  "link",
  "templateId",
  // released reports and the all-time view
  "period",
  "nResponses",
  "releasedAt",
  "content",
  "rating",
  "newInfo",
  "updatedAt",
  // report content: codes, fixed display lines and counts only
  "version",
  "sections",
  "works",
  "workOn",
  "fit",
  "other",
  "code",
  "polarity",
  "kind",
  "line",
  "stage",
  "stageLabel",
  "count",
  "of",
  "interestChanged",
  "notShown",
  "total",
  "fixable",
]);

function keysAtEveryDepth(value: unknown, path = "$"): { path: string; key: string }[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => keysAtEveryDepth(item, `${path}[${index}]`));
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => [{ path, key }, ...keysAtEveryDepth(child, `${path}.${key}`)]);
}

// 03:00 UTC on Nov 27 is still Nov 26 in Los Angeles.
const NOW = "2026-11-27T03:00:00.000Z";

describe("account export", () => {
  let t: TestContext;
  let alex: SeededAccount;
  let other: SeededAccount;
  let exported: AccountExport;

  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset(NOW);
    const staff = await makeStaff(t.ctx);
    alex = await seedAccount(t.ctx, staff.id, { email: "alex.export@example.com", label: "Jordan from climbing" });
    other = await seedAccount(t.ctx, staff.id, { email: "someone.else@example.com", label: "Riley from work" });
    await t.ctx.db.update(users).set({ timeZone: "America/Los_Angeles" }).where(eq(users.id, alex.userId));
  });
  afterAll(async () => {
    await t.close();
  });

  /** Dates whose links show each dashboard status, plus a "no reply yet" that is due in UTC but not yet in LA. */
  async function addStatusVariety() {
    const day = (n: number) => `2026-11-${String(n).padStart(2, "0")}`;
    const expired = await makeDate(t.ctx, alex.userId, { label: "Expired link", dateOfDate: day(10) });
    await makeRequest(t.ctx, expired, { createdAt: addDays(t.clock.now(), -8), templateId: "after_silence" });
    const stopped = await makeDate(t.ctx, alex.userId, { label: "Stopped link", dateOfDate: day(9), outcome: "ended" });
    await makeRequest(t.ctx, stopped, { status: "stopped", templateId: "after_ended" });
    const wrong = await makeDate(t.ctx, alex.userId, { label: "Wrong person", dateOfDate: day(8) });
    await makeRequest(t.ctx, wrong, { status: "wrong_person", templateId: "link_only" });
    await makeDate(t.ctx, alex.userId, { label: "Asked a week ago, LA time", dateOfDate: day(7), outcome: "waiting", askedOn: "2026-11-20" });
    await makeDate(t.ctx, alex.userId, { label: "Nothing logged yet", dateOfDate: day(6), outcome: null });
  }

  it("holds the account, the date log with each link's dashboard status, released reports and the all-time view", async () => {
    await addStatusVariety();
    exported = await exportAccount(t.ctx, alex.userId);

    expect(exported.exportedAt).toBe(NOW);
    expect(exported.account).toEqual({
      email: "alex.export@example.com",
      firstName: "Alex",
      pronoun: "they",
      timeZone: "America/Los_Angeles",
      plan: "beta",
      status: "active",
      createdAt: NOW,
      onboardedAt: NOW,
    });
    // Newest date of the date first, as on the dashboard.
    expect(exported.dates.map((d) => [d.label, d.displayOutcome, d.link?.status ?? null, d.link?.templateId ?? null])).toEqual([
      ["Jordan from climbing", "no", "live", "after_no"],
      ["Expired link", "no", "expired", "after_silence"],
      ["Stopped link", "ended", "stopped", "after_ended"],
      ["Wrong person", "no", "wrong_person", "link_only"],
      ["Asked a week ago, LA time", "waiting", null, null],
      ["Nothing logged yet", null, null, null],
      ["Jordan from climbing (2)", "no_reply", null, null],
    ]);
    expect(exported.dates[6]).toEqual({
      label: "Jordan from climbing (2)",
      dateOfDate: "2026-10-31",
      metVia: "app",
      outcome: "waiting",
      displayOutcome: "no_reply",
      askedOn: "2026-11-01",
      createdAt: NOW,
      link: null,
    });
    expect(exported.dates[0]!.link).toEqual({ status: "live", createdAt: NOW, templateId: "after_no" });
    expect(exported.reports).toEqual([
      { period: "2026-11", nResponses: 3, releasedAt: NOW, content: reportContent("2026-11"), rating: 4, newInfo: true },
    ]);
    expect(exported.allTime).toEqual({ nResponses: 3, updatedAt: NOW, content: reportContent("all-time") });
  });

  it("contains only allowed keys, at every depth", async () => {
    await addStatusVariety();
    exported = await exportAccount(t.ctx, alex.userId);
    const unexpected = keysAtEveryDepth(exported).filter(({ key }) => !ALLOWED_KEYS.has(key));
    expect(unexpected).toEqual([]);
  });

  it("holds nothing a responder sent, no internal ids, tokens or hashes, and nothing of another requester's", async () => {
    exported = await exportAccount(t.ctx, alex.userId);
    const text = JSON.stringify(exported);
    const forbidden = [
      ...alex.ownIds,
      alex.safetyReportId,
      ...alex.tokens,
      ...alex.secrets,
      other.email,
      other.label,
      ...other.ownIds,
    ];
    expect(forbidden.filter((value) => text.includes(value))).toEqual([]);
    // The withdrawn link of the deleted date has no dashboard entry, so it isn't there either.
    expect(exported.dates.map((d) => d.label)).not.toContain(`${alex.label} (deleted)`);
  });

  it("drops anything stored in a report beyond the report contract", async () => {
    const tampered = reportContent("2026-11", { responseIds: alex.responseIds, quotes: ["he talked over me"] });
    (tampered.sections.works[0] as Record<string, unknown>).responseId = alex.responseIds[0];
    await t.ctx.db.update(reports).set({ content: tampered }).where(eq(reports.userId, alex.userId));

    exported = await exportAccount(t.ctx, alex.userId);
    expect(exported.reports[0]!.content).toEqual(reportContent("2026-11"));
    expect(JSON.stringify(exported)).not.toContain("he talked over me");
  });

  it("leaves out report content that no longer fits the contract rather than exporting it raw", async () => {
    await t.ctx.db.update(reports).set({ content: { lines: ["he talked over me"] } }).where(eq(reports.userId, alex.userId));

    exported = await exportAccount(t.ctx, alex.userId);
    expect(exported.reports[0]).toMatchObject({ period: "2026-11", content: null });
    expect(t.logger.entries.map((entry) => entry.event)).toContain("export_report_content_invalid");
  });

  it("works for a new account with nothing logged", async () => {
    const fresh = await makeUser(t.ctx, { onboarded: false });
    expect(await exportAccount(t.ctx, fresh.id)).toEqual({
      exportedAt: NOW,
      account: {
        email: fresh.email,
        firstName: null,
        pronoun: null,
        timeZone: "UTC",
        plan: "beta",
        status: "active",
        createdAt: NOW,
        onboardedAt: null,
      },
      dates: [],
      reports: [],
      allTime: null,
    });
  });

  it("is not found for an unknown account", async () => {
    const error = await exportAccount(t.ctx, "00000000-0000-4000-8000-000000000000").catch((e: unknown) => e);
    expect(isAppError(error) && error.code).toBe("not_found");
  });
});
