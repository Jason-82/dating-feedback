import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { HOUR_MS } from "@/server/clock";
import { users } from "@/server/db/schema";
import { isAppError } from "@/server/errors";
import { completeOnboarding, getMe, normalizeFirstName, updateProfile, type OnboardingInput } from "@/server/account/profile";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeUser } from "../helpers/fixtures";
import { resetDatabase } from "./helpers";

describe("requester profile", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await resetDatabase(t);
  });
  afterAll(async () => {
    await t.close();
  });

  async function userRow(id: string) {
    const [row] = await t.ctx.db.select().from(users).where(eq(users.id, id));
    return row!;
  }

  describe("getMe", () => {
    it("returns the requester's own account view", async () => {
      const user = await makeUser(t.ctx, { email: "me@example.com", firstName: "Jo", pronoun: "she", status: "suspended" });

      expect(await getMe(t.ctx, user.id)).toEqual({
        email: "me@example.com",
        firstName: "Jo",
        pronoun: "she",
        onboarded: true,
        plan: "beta",
        status: "suspended",
      });
    });

    it("reports a new account as not onboarded", async () => {
      const user = await makeUser(t.ctx, { onboarded: false });

      expect(await getMe(t.ctx, user.id)).toMatchObject({ firstName: null, pronoun: null, onboarded: false, status: "active" });
    });

    it("throws not_found for an account that no longer exists", async () => {
      await expect(getMe(t.ctx, crypto.randomUUID())).rejects.toMatchObject({ code: "not_found" });
    });
  });

  describe("completeOnboarding", () => {
    it("records the 18+ confirmation, first name and pronoun, and marks onboarding done", async () => {
      const user = await makeUser(t.ctx, { onboarded: false });

      const me = await completeOnboarding(t.ctx, user.id, { ageConfirmed: true, firstName: "  Zoë ", pronoun: "they" });

      expect(me).toMatchObject({ firstName: "Zoë", pronoun: "they", onboarded: true });
      const row = await userRow(user.id);
      expect(row).toMatchObject({ firstName: "Zoë", pronoun: "they", ageConfirmedAt: t.clock.now(), onboardedAt: t.clock.now() });
    });

    it("is repeatable: updates the name and pronoun and keeps the first confirmation time", async () => {
      const user = await makeUser(t.ctx, { onboarded: false });
      const first = t.clock.now();
      await completeOnboarding(t.ctx, user.id, { ageConfirmed: true, firstName: "Sam", pronoun: "he" });

      t.clock.advance(HOUR_MS);
      const me = await completeOnboarding(t.ctx, user.id, { ageConfirmed: true, firstName: "Samuel", pronoun: "they" });

      expect(me).toMatchObject({ firstName: "Samuel", pronoun: "they", onboarded: true });
      expect(await userRow(user.id)).toMatchObject({ ageConfirmedAt: first, onboardedAt: first });
    });

    it("refuses to continue without the 18+ confirmation", async () => {
      const user = await makeUser(t.ctx, { onboarded: false });
      const body = { ageConfirmed: false, firstName: "Sam", pronoun: "he" } as unknown as OnboardingInput;

      await expect(completeOnboarding(t.ctx, user.id, body)).rejects.toMatchObject({ code: "bad_request" });
      expect((await userRow(user.id)).onboardedAt).toBeNull();
    });

    it("rejects an unknown pronoun", async () => {
      const user = await makeUser(t.ctx, { onboarded: false });
      const body = { ageConfirmed: true, firstName: "Sam", pronoun: "xe" } as unknown as OnboardingInput;

      await expect(completeOnboarding(t.ctx, user.id, body)).rejects.toMatchObject({ code: "bad_request" });
    });

    it("rejects a name that could carry contact details, without echoing it, and saves nothing", async () => {
      const user = await makeUser(t.ctx, { onboarded: false });

      const error = await completeOnboarding(t.ctx, user.id, { ageConfirmed: true, firstName: "Call 555-1234", pronoun: "he" }).catch((e: unknown) => e);

      expect(isAppError(error) && error.code).toBe("bad_request");
      expect((error as Error).message).not.toContain("555");
      expect(await userRow(user.id)).toMatchObject({ firstName: null, onboardedAt: null });
    });
  });

  describe("updateProfile", () => {
    it("changes the first name and pronoun responders see", async () => {
      const user = await makeUser(t.ctx);

      expect(await updateProfile(t.ctx, user.id, { firstName: "Mary-Kate" })).toMatchObject({ firstName: "Mary-Kate", pronoun: "they" });
      expect(await updateProfile(t.ctx, user.id, { pronoun: "she" })).toMatchObject({ firstName: "Mary-Kate", pronoun: "she" });
      expect(await userRow(user.id)).toMatchObject({ firstName: "Mary-Kate", pronoun: "she" });
    });

    it("rejects invalid names and empty updates", async () => {
      const user = await makeUser(t.ctx);

      await expect(updateProfile(t.ctx, user.id, { firstName: "x@y.com" })).rejects.toMatchObject({ code: "bad_request" });
      await expect(updateProfile(t.ctx, user.id, {})).rejects.toMatchObject({ code: "bad_request" });
      expect((await userRow(user.id)).firstName).toBe("Alex");
    });

    it("throws not_found for an account that no longer exists", async () => {
      await expect(updateProfile(t.ctx, crypto.randomUUID(), { pronoun: "he" })).rejects.toMatchObject({ code: "not_found" });
    });
  });

  describe("first name rules", () => {
    it.each([
      ["Zoë", "Zoë"],
      ["José", "José"],
      ["O'Brien", "O'Brien"],
      ["D’Angelo", "D’Angelo"],
      ["Mary-Kate", "Mary-Kate"],
      ["Anne  Marie", "Anne Marie"],
      ["J.R.", "J.R."],
      ["A.J.", "A.J."],
      ["St. John", "St. John"],
      ["李", "李"],
      ["Иван", "Иван"],
      ["محمد", "محمد"],
      ["प्रिया", "प्रिया"],
      ["Ｓａｍ", "Sam"],
      ["José", "José"],
      ["a".repeat(40), "a".repeat(40)],
    ])("accepts %j as %j", (input, expected) => {
      expect(normalizeFirstName(input)).toBe(expected);
    });

    it.each([
      ["a phone number", "Call 555-1234"],
      ["an email address", "x@y.com"],
      ["a URL", "http://a.b"],
      ["a bare domain", "bit.ly"],
      ["a www domain", "www.example.com"],
      ["a domain after a name", "Sam x.co"],
      ["fullwidth digits", "Ｓａｍ１２３"],
      ["a fullwidth at sign", "sam＠mail"],
      ["an emoji", "Sam 😀"],
      ["a control character", "Sam\u0007"],
      ["a line break", "Sam\nJones"],
      ["a bidi override", "Sam‮evil"],
      ["a zero-width space", "Sa​m"],
      ["a leading hyphen", "-Sam"],
      ["a leading apostrophe", "'Sam"],
      ["a leading combining mark", "́Sam"],
      ["only spaces", "   "],
      ["nothing", ""],
      ["41 letters", "a".repeat(41)],
      ["a hashtag", "#sam"],
      ["an underscore handle", "sam_dates"],
    ])("rejects %s", (_label, input) => {
      const error = (() => {
        try {
          normalizeFirstName(input);
          return null;
        } catch (e) {
          return e;
        }
      })();
      expect(isAppError(error) && error.code).toBe("bad_request");
    });

    it("stores accepted names within the database's length rule", async () => {
      const user = await makeUser(t.ctx, { onboarded: false });

      await completeOnboarding(t.ctx, user.id, { ageConfirmed: true, firstName: "Ａ".repeat(40), pronoun: "she" });

      expect((await userRow(user.id)).firstName).toBe("A".repeat(40));
    });
  });
});
