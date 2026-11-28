import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { addDays } from "@/server/clock";
import { themeItems } from "@/server/db/schema";
import { LIST_ACCESS_OBJECT_ID, listOtherLabels, TAXONOMY_REVIEW_ACCESS_REASON } from "@/server/moderation";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeAnsweredLink, makeStaff, makeUser, type ItemSpec } from "../helpers/fixtures";
import { accessLogRows, appErrorOf, makeShadowResponse, resetModerationTest } from "./support";

const NOW = "2026-11-10T12:00:00.000Z";
const PARAPHRASE = "Spent most of dinner describing a former partner";

describe("taxonomy review: other labels", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await resetModerationTest(t, NOW);
  });
  afterAll(async () => {
    await t.close();
  });

  const interview = (code: string): ItemSpec => ({ code, polarity: "negative", source: "interview" });

  /** Two pooled responses with open labels, plus labels that must never be listed. */
  async function seedLabels() {
    const user = await makeUser(t.ctx);
    const first = new Date(NOW);
    const later = addDays(first, 2);
    const a = await makeAnsweredLink(t.ctx, user.id, {
      completedAt: first,
      items: [interview("other.talked_about_an_ex"), interview("other.no_spark"), interview("conversation.work_talk"), interview("other.weird")],
    });
    await makeAnsweredLink(t.ctx, user.id, {
      completedAt: later,
      items: [interview("other.talked_about_an_ex"), interview("other.kept_checking_the_time"), interview("other.kept_checking_the_time")],
    });
    // A second device's answers and a response kept out of reports for safety: never listed.
    await makeShadowResponse(t.ctx, a.request, [{ code: "other.label_from_second_device", polarity: "negative" }]);
    await makeAnsweredLink(t.ctx, user.id, { excludedReason: "safety", items: [interview("other.label_from_safety_case")] });

    const [labelled] = await t.ctx.db.select().from(themeItems).where(eq(themeItems.responseId, a.response.id));
    await t.ctx.db
      .update(themeItems)
      .set({ paraphraseEnc: t.ctx.crypto.encrypt(PARAPHRASE, { table: "theme_items", column: "paraphrase", id: labelled!.id }) })
      .where(eq(themeItems.id, labelled!.id));
    return { later };
  }

  it("aggregates other.* labels outside the taxonomy, most widely recurring first", async () => {
    const staff = await makeStaff(t.ctx);
    const { later } = await seedLabels();

    const { labels } = await listOtherLabels(t.ctx, staff);

    expect(labels).toEqual([
      { code: "other.talked_about_an_ex", label: "talked about an ex", count: 2, responses: 2, lastSeenAt: later.toISOString() },
      { code: "other.kept_checking_the_time", label: "kept checking the time", count: 2, responses: 1, lastSeenAt: later.toISOString() },
    ]);
  });

  it("never includes paraphrases, taxonomy codes, malformed labels, shadow or excluded responses", async () => {
    const staff = await makeStaff(t.ctx);
    await seedLabels();
    const [withParaphrase] = await t.ctx.db.select().from(themeItems).where(eq(themeItems.code, "other.talked_about_an_ex"));

    const result = await listOtherLabels(t.ctx, staff);
    const text = JSON.stringify(result);

    expect(text).not.toContain("former partner");
    expect(text).not.toContain(withParaphrase!.paraphraseEnc ?? "no ciphertext");
    for (const hidden of ["other.no_spark", "conversation.work_talk", "other.weird", "second_device", "safety_case"]) {
      expect(text).not.toContain(hidden);
    }
    expect(result.labels.every((row) => Object.keys(row).sort().join() === "code,count,label,lastSeenAt,responses")).toBe(true);
  });

  it("logs the review as a staff read of the list", async () => {
    const staff = await makeStaff(t.ctx);

    expect(await listOtherLabels(t.ctx, staff)).toEqual({ labels: [] });

    const log = await accessLogRows(t.ctx);
    expect(log.map((row) => [row.staffId, row.objectType, row.objectId, row.reason])).toEqual([
      [staff.id, "taxonomy_other", LIST_ACCESS_OBJECT_ID, TAXONOMY_REVIEW_ACCESS_REASON],
    ]);
  });

  it("refuses a disabled staff account and logs nothing", async () => {
    const staff = await makeStaff(t.ctx);
    await seedLabels();

    expect((await appErrorOf(listOtherLabels(t.ctx, { ...staff, disabledAt: t.clock.now() }))).code).toBe("forbidden");
    expect(await accessLogRows(t.ctx)).toEqual([]);
  });
});
