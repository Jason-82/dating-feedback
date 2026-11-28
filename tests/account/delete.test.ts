import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { AppContext } from "@/server/context";
import { safetyReports, staffAccessLog, users } from "@/server/db/schema";
import { deleteAccount } from "@/server/account/delete";
import { accountDeletedEmail } from "@/server/email/templates";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeStaff } from "../helpers/fixtures";
import { allRows, SAFETY_DETAILS, seedAccount, type SeededAccount } from "./support";

describe("account deletion", () => {
  let t: TestContext;
  let staffId: string;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset("2026-11-27T12:00:00.000Z");
    staffId = (await makeStaff(t.ctx)).id;
  });
  afterAll(async () => {
    await t.close();
  });

  /** Rows, in any table, whose JSON mentions any of `needles` (ids, emails), case-insensitively. */
  async function rowsMentioning(needles: string[]) {
    const lowered = needles.map((needle) => needle.toLowerCase());
    return (await allRows(t.ctx)).filter(({ row }) => lowered.some((needle) => row.toLowerCase().includes(needle)));
  }

  const traceOf = (account: SeededAccount) => [account.email, ...account.ownIds];

  it("acceptance: deleting an account removes all of that requester's data, from every table", async () => {
    const alex = await seedAccount(t.ctx, staffId, { email: "alex.delete@example.com" });
    const other = await seedAccount(t.ctx, staffId);
    expect((await rowsMentioning(traceOf(alex))).length).toBeGreaterThan(30);
    const othersBefore = await rowsMentioning(traceOf(other));

    expect(await deleteAccount(t.ctx, alex.userId)).toEqual({ deleted: true });

    expect(await rowsMentioning(traceOf(alex))).toEqual([]);
    // Nothing of anyone else's changed.
    expect(await rowsMentioning(traceOf(other))).toEqual(othersBefore);
  });

  it("keeps a safety report with moderation, detached from the account and the link, with its audit trail", async () => {
    const alex = await seedAccount(t.ctx, staffId);
    await deleteAccount(t.ctx, alex.userId);

    const [report] = await t.ctx.db.select().from(safetyReports).where(eq(safetyReports.id, alex.safetyReportId));
    expect(report).toMatchObject({ userId: null, requestId: null, status: "open", contentDeletedAt: null });
    expect(t.ctx.crypto.decrypt(report!.detailsEnc!, { table: "safety_reports", column: "details", id: report!.id })).toBe(SAFETY_DETAILS);
    const reads = await t.ctx.db.select().from(staffAccessLog).where(eq(staffAccessLog.objectId, alex.safetyReportId));
    expect(reads).toHaveLength(1);
  });

  it("sends the goodbye email to the address the account had, with no date or report content", async () => {
    const alex = await seedAccount(t.ctx, staffId, { label: "Jordan from climbing" });
    await deleteAccount(t.ctx, alex.userId);

    const expected = accountDeletedEmail({ to: alex.email, appName: t.ctx.config.appName });
    expect(t.email.sent).toEqual([expect.objectContaining({ to: alex.email, subject: expected.subject, text: expected.text, tag: "account" })]);
    expect(t.email.sent[0]!.text).not.toContain("Jordan");
  });

  it("logs the deletion by id only", async () => {
    const alex = await seedAccount(t.ctx, staffId);
    await deleteAccount(t.ctx, alex.userId);
    expect(t.logger.entries).toEqual([{ level: "info", event: "account_deleted", fields: { user_id: alex.userId } }]);
  });

  it("stands when the goodbye email can't be sent, and logs the failure by class name only", async () => {
    const alex = await seedAccount(t.ctx, staffId);
    const failingEmail: AppContext["email"] = {
      send: async () => {
        throw new TypeError(`provider rejected ${alex.email}`);
      },
    };

    expect(await deleteAccount({ ...t.ctx, email: failingEmail }, alex.userId)).toEqual({ deleted: true });
    expect(await t.ctx.db.select().from(users).where(eq(users.id, alex.userId))).toEqual([]);
    const failure = t.logger.entries.find((entry) => entry.event === "account_deleted_email_failed");
    expect(failure).toEqual({ level: "warn", event: "account_deleted_email_failed", fields: { error_name: "TypeError" } });
    expect(JSON.stringify(t.logger.entries)).not.toContain(alex.email);
  });

  it("deletes nothing and sends nothing for an unknown or malformed id, or a second time", async () => {
    const alex = await seedAccount(t.ctx, staffId);
    const before = (await allRows(t.ctx)).length;

    expect(await deleteAccount(t.ctx, "00000000-0000-4000-8000-000000000000")).toEqual({ deleted: false });
    expect(await deleteAccount(t.ctx, "not-a-uuid")).toEqual({ deleted: false });
    expect((await allRows(t.ctx)).length).toBe(before);
    expect(t.email.sent).toEqual([]);

    await deleteAccount(t.ctx, alex.userId);
    t.email.clear();
    expect(await deleteAccount(t.ctx, alex.userId)).toEqual({ deleted: false });
    expect(t.email.sent).toEqual([]);
  });
});
