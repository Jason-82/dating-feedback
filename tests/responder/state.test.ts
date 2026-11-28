import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { DAY_MS } from "@/server/clock";
import { dates, interviews, requests, responses, users } from "@/server/db/schema";
import { prepareInterviewStart } from "@/server/responder/claim";
import { submitQuick } from "@/server/responder/quick";
import { formatDateLabel, getResponderState } from "@/server/responder/state";
import { ResponderState } from "@/lib/contracts";
import { CONSENT_VERSION } from "@/lib/copy";
import { createTestContext, type TestContext } from "../helpers/context";
import { consent, insertInterview, makeLink, QUICK, resetTestState, sampleTranscript } from "./support";

// The auth module is built in parallel; nothing here signs in, so its session lookup is stubbed out.
vi.mock("@/server/auth/sessions", () => ({ SESSION_COOKIE: "sid", getUserForSession: async () => null }));

describe("responder state (GET /api/r/{token})", () => {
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

  describe("a live link", () => {
    it("returns the landing fields fixed when the link was made, and no session for a fresh device", async () => {
      const link = await makeLink(t.ctx, { dateOfDate: "2026-11-21" });
      const state = await getResponderState(t.ctx, link.token);
      expect(state).toEqual({
        state: "live",
        firstName: "Alex",
        pronoun: "they",
        dateLabel: "Nov 21",
        context: "single_date",
        expiresAt: link.expiresAt.toISOString(),
        consentVersion: CONSENT_VERSION,
        preview: false,
        session: null,
      });
      expect(ResponderState.safeParse(state).success).toBe(true);
    });

    it("uses the context the link was made with, not the date's current outcome", async () => {
      const link = await makeLink(t.ctx, { context: "ended_after_dates" });
      await t.ctx.db.update(dates).set({ outcome: "no" }).where(eq(dates.id, link.dateId));
      expect(await getResponderState(t.ctx, link.token)).toMatchObject({ state: "live", context: "ended_after_dates" });
    });

    it("formats the date of the date as a short month and day", () => {
      expect(formatDateLabel("2026-11-21")).toBe("Nov 21");
      expect(formatDateLabel("2026-01-05")).toBe("Jan 5");
      expect(formatDateLabel("2025-12-31")).toBe("Dec 31");
    });
  });

  describe("expiry", () => {
    it("reads as expired once its 7 days have passed, whatever the stored status says", async () => {
      const link = await makeLink(t.ctx);
      t.clock.set(new Date(link.expiresAt.getTime() - 1));
      expect((await getResponderState(t.ctx, link.token)).state).toBe("live");
      t.clock.set(link.expiresAt);
      expect(await getResponderState(t.ctx, link.token)).toEqual({ state: "expired" });
      const [stored] = await t.ctx.db.select({ status: requests.status }).from(requests).where(eq(requests.id, link.requestId));
      expect(stored?.status).toBe("live");
    });

    it("reads a link the daily job marked expired as expired", async () => {
      const link = await makeLink(t.ctx, { status: "expired" });
      expect(await getResponderState(t.ctx, link.token)).toEqual({ state: "expired" });
    });
  });

  describe("closed links", () => {
    it.each(["stopped", "wrong_person", "withdrawn"] as const)("reads a %s link as closed", async (status) => {
      const link = await makeLink(t.ctx, { status });
      expect(await getResponderState(t.ctx, link.token)).toEqual({ state: "closed" });
    });

    it("reads a closed link as closed even after its expiry", async () => {
      const link = await makeLink(t.ctx, { status: "stopped" });
      t.clock.advance(8 * DAY_MS);
      expect(await getResponderState(t.ctx, link.token)).toEqual({ state: "closed" });
    });

    it("reads a link whose date was deleted as closed", async () => {
      const link = await makeLink(t.ctx);
      await t.ctx.db.delete(dates).where(eq(dates.id, link.dateId));
      expect(await getResponderState(t.ctx, link.token)).toEqual({ state: "closed" });
    });

    it.each([
      ["suspended", { status: "suspended" }],
      ["banned", { status: "banned" }],
      ["not onboarded", { onboardedAt: null }],
    ] as const)("reads the link of a requester who is %s as closed", async (_label, change) => {
      const link = await makeLink(t.ctx);
      await t.ctx.db.update(users).set(change).where(eq(users.id, link.requesterId));
      expect(await getResponderState(t.ctx, link.token)).toEqual({ state: "closed" });
    });

    it("reads the link of a deleted account as closed", async () => {
      const link = await makeLink(t.ctx);
      await t.ctx.db.delete(users).where(eq(users.id, link.requesterId));
      expect(await getResponderState(t.ctx, link.token)).toEqual({ state: "closed" });
    });
  });

  describe("this device's progress", () => {
    it("follows the device from the choice to the quick option's thank-you", async () => {
      const link = await makeLink(t.ctx);
      const resumeToken = await consent(t.ctx, link.token);
      expect(await getResponderState(t.ctx, link.token, { resumeToken })).toMatchObject({
        session: { quickSubmitted: false, interview: "none" },
      });
      await submitQuick(t.ctx, link.token, { resumeToken }, QUICK);
      const state = await getResponderState(t.ctx, link.token, { resumeToken });
      expect(state).toMatchObject({ session: { quickSubmitted: true, interview: "none" } });
      expect(ResponderState.safeParse(state).success).toBe(true);
    });

    it("returns the chat so far while this device's interview is open, and only that", async () => {
      const link = await makeLink(t.ctx);
      const resumeToken = await consent(t.ctx, link.token);
      const { responseId } = await prepareInterviewStart(t.ctx, link.token, { resumeToken });
      const interviewId = await insertInterview(t.ctx, link, responseId, { transcript: sampleTranscript(t.clock.now()) });

      const open = await getResponderState(t.ctx, link.token, { resumeToken });
      expect(open).toMatchObject({
        session: {
          quickSubmitted: false,
          interview: "active",
          messages: [
            { role: "interviewer", text: "Hi, I'm an AI." },
            { role: "interviewer", text: "What was the best part of the date?" },
            { role: "responder", text: "The walk by the river." },
          ],
        },
      });
      expect(ResponderState.safeParse(open).success).toBe(true);

      await t.ctx.db.update(interviews).set({ endedAt: t.clock.now(), endReason: "completed" }).where(eq(interviews.id, interviewId));
      const ended = await getResponderState(t.ctx, link.token, { resumeToken });
      expect(ended).toMatchObject({ session: { quickSubmitted: false, interview: "ended" } });
      expect(ended.state === "live" && ended.session && "messages" in ended.session).toBe(false);
    });

    it("never shows another device's progress", async () => {
      const link = await makeLink(t.ctx);
      const first = await consent(t.ctx, link.token);
      await submitQuick(t.ctx, link.token, { resumeToken: first }, QUICK);
      const { responseId } = await prepareInterviewStart(t.ctx, link.token, { resumeToken: first });
      await insertInterview(t.ctx, link, responseId, { transcript: sampleTranscript(t.clock.now()) });

      const second = await consent(t.ctx, link.token);
      expect(await getResponderState(t.ctx, link.token, { resumeToken: second })).toMatchObject({
        session: { quickSubmitted: false, interview: "none" },
      });
      expect(await getResponderState(t.ctx, link.token)).toMatchObject({ state: "live", session: null });
    });

    it("gives no session for a resume token from another link or a garbled one", async () => {
      const link = await makeLink(t.ctx);
      const other = await makeLink(t.ctx);
      const otherResume = await consent(t.ctx, other.token);
      for (const resumeToken of [otherResume, "garbled", ""]) {
        expect(await getResponderState(t.ctx, link.token, { resumeToken })).toMatchObject({ state: "live", session: null });
      }
    });

    it("keeps a chat that ended on signs of a minor ended, even once the chat is deleted", async () => {
      const link = await makeLink(t.ctx);
      const resumeToken = await consent(t.ctx, link.token);
      const { responseId } = await prepareInterviewStart(t.ctx, link.token, { resumeToken });
      await t.ctx.db.update(responses).set({ excludedReason: "minor", minorFlag: true }).where(eq(responses.id, responseId));
      expect(await getResponderState(t.ctx, link.token, { resumeToken })).toMatchObject({ session: { interview: "ended" } });
    });

    it("resumes an unreadable transcript as an empty chat and logs no content", async () => {
      const link = await makeLink(t.ctx);
      const resumeToken = await consent(t.ctx, link.token);
      const { responseId } = await prepareInterviewStart(t.ctx, link.token, { resumeToken });
      const interviewId = await insertInterview(t.ctx, link, responseId, { transcript: sampleTranscript(t.clock.now()) });
      // A ciphertext bound to another row fails authentication.
      const [donor] = await t.ctx.db.select({ enc: interviews.transcriptEnc }).from(interviews).where(eq(interviews.id, interviewId));
      await t.ctx.db.delete(interviews).where(eq(interviews.id, interviewId));
      await t.ctx.db.insert(interviews).values({
        id: crypto.randomUUID(),
        responseId,
        requestId: link.requestId,
        promptVersion: "test",
        context: "single_date",
        startedAt: t.clock.now(),
        state: {},
        transcriptEnc: donor!.enc,
      });

      expect(await getResponderState(t.ctx, link.token, { resumeToken })).toMatchObject({
        session: { interview: "active", messages: [] },
      });
      const warning = t.logger.entries.find((entry) => entry.event === "responder_transcript_unreadable");
      expect(warning?.fields).toMatchObject({ error_name: "FieldDecryptError" });
      expect(JSON.stringify(t.logger.entries)).not.toContain("river");
    });
  });
});
