import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { requestMagicLink } from "@/server/auth";
import { testOutbox } from "@/server/db/schema";
import { createOutboxEmailSender, listOutboxEmails, OUTBOX_PAGE_SIZE } from "@/server/email/outbox";
import { magicLinkEmail, reportReadyEmail } from "@/server/email/templates";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";

/**
 * The test environment keeps every email in test_outbox instead of sending it, and the test panel
 * lists them newest first. Nowhere else can the outbox exist.
 */

let t: StagingTestContext;
beforeAll(async () => {
  t = await createStagingTestContext({ now: "2026-11-20T10:00:00.000Z" });
});
beforeEach(async () => {
  await t.reset("2026-11-20T10:00:00.000Z");
});
afterAll(async () => {
  await t.close();
});

describe("the email outbox", () => {
  it("is the test environment's sender: an email is stored, at test time, with only its address, subject and text", async () => {
    const message = magicLinkEmail({ to: "pretend@example.com", url: "https://date-feedback-test.vercel.app/auth/verify#t=abc", appName: "Date Feedback", minutesValid: 15 });
    const { id } = await t.ctx.email.send({ ...message, html: "<p>never kept</p>" });
    const rows = await t.ctx.db.select().from(testOutbox);
    expect(rows).toEqual([
      { id, toAddress: "pretend@example.com", subject: message.subject, text: message.text, createdAt: t.ctx.clock.now() },
    ]);
  });

  it("takes the emails the app sends, a sign-in link among them, instead of sending them", async () => {
    await requestMagicLink(t.ctx, { email: "Someone@Example.com", purpose: "requester", ip: "198.51.100.7" });
    const [email] = await listOutboxEmails(t.ctx);
    expect(email).toMatchObject({ to: "someone@example.com", subject: "Your sign-in link for Date Feedback" });
    expect(email!.text).toMatch(/https:\/\/date-feedback-test\.vercel\.app\/auth\/verify#t=[A-Za-z0-9_-]{43}/);
  });

  it("lists the newest first, in test time, as many as asked for", async () => {
    for (const [index, month] of ["November", "December", "January"].entries()) {
      await t.ctx.email.send(reportReadyEmail({ to: "r@example.com", monthName: month, reportUrl: `https://x.test/reports/${index}`, appName: "Date Feedback" }));
      t.clock.advance(60_000);
    }
    const subjects = (await listOutboxEmails(t.ctx)).map((email) => email.subject);
    expect(subjects).toEqual(["Your January report is ready", "Your December report is ready", "Your November report is ready"]);
    expect((await listOutboxEmails(t.ctx, 2)).map((email) => email.subject)).toEqual(subjects.slice(0, 2));
    expect(OUTBOX_PAGE_SIZE).toBe(100);
    const [newest] = await listOutboxEmails(t.ctx);
    expect(newest!.sentAt).toBe("2026-11-20T10:02:00.000Z");
  });
});

describe("the outbox anywhere else", () => {
  let other: TestContext;
  beforeAll(async () => {
    other = await createTestContext();
  });
  afterAll(async () => {
    await other.close();
  });

  it("can't be built outside the test environment", () => {
    for (const env of ["development", "test", "production"] as const) {
      expect(() => createOutboxEmailSender({ config: { env }, db: other.ctx.db, clock: other.clock })).toThrow(
        "The email outbox exists only in the test environment (APP_ENV=staging)",
      );
    }
  });

  it("can't be listed outside the test environment", async () => {
    await expect(listOutboxEmails(other.ctx)).rejects.toMatchObject({ code: "not_found", status: 404 });
  });
});
