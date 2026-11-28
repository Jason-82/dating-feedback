import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { addDays, DAY_MS, HOUR_MS, MINUTE_MS } from "@/server/clock";
import {
  authMagicLinks,
  authSessions,
  dates,
  interviews,
  jobs,
  llmCallCounters,
  rateLimitBuckets,
  reports,
  requests,
  responses,
  safetyReports,
  themeItems,
} from "@/server/db/schema";
import { hashToken, randomToken } from "@/server/crypto/tokens";
import { queueNoReplyReminders } from "@/server/dates/reminders";
import {
  MaintenanceIncompleteError,
  purgeDueTranscripts,
  purgeShortLivedRows,
  runDailyMaintenance,
  type MaintenanceCounts,
} from "@/server/retention/maintenance";
import { createTestContext, type TestContext } from "../helpers/context";
import { makeDate, makeRequest, makeResponse, makeUser } from "../helpers/fixtures";
import { interviewRow, makeInterview, makeItem, makeShadow, PARAPHRASE_TEXT, responseExists, TRANSCRIPT_TEXT } from "./support";

// The reminder query belongs to the dates module and has its own tests; here it is a stub.
vi.mock("@/server/dates/reminders", () => ({ queueNoReplyReminders: vi.fn(async () => 0), sendNoReplyReminder: vi.fn() }));

const NOW = "2026-11-27T15:00:00.000Z";
const DAY = "2026-11-27";

describe("daily maintenance", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset(NOW);
    vi.mocked(queueNoReplyReminders).mockReset().mockResolvedValue(0);
  });
  afterAll(async () => {
    await t.close();
  });

  const now = () => t.clock.now();
  const ago = (ms: number) => new Date(now().getTime() - ms);

  /** A link (made `createdAgoMs` ago) with the requester's own date. */
  async function link(overrides: Parameters<typeof makeRequest>[2] = {}, createdAgoMs = HOUR_MS) {
    const user = await makeUser(t.ctx);
    const date = await makeDate(t.ctx, user.id);
    return makeRequest(t.ctx, date, { createdAt: ago(createdAgoMs), ...overrides });
  }

  /** A link with its pooled response (and that response's quick theme item). */
  async function answeredLink(overrides: Parameters<typeof makeRequest>[2] = {}, createdAgoMs = HOUR_MS) {
    const request = await link(overrides, createdAgoMs);
    const response = await makeResponse(t.ctx, request, { items: [{ code: "positive.easy_to_talk_to", polarity: "positive" }] });
    return { request, response: { id: response.id, requestId: request.id } };
  }

  async function run(): Promise<MaintenanceCounts> {
    return runDailyMaintenance(t.ctx, DAY);
  }

  describe("links", () => {
    it("records a live link as expired once its 7 days have passed, and touches nothing else", async () => {
      const past = await link({}, 8 * DAY_MS);
      const exactly = await link({}, 7 * DAY_MS);
      const fresh = await link({}, 6 * DAY_MS);
      const stopped = await link({ status: "stopped" }, 8 * DAY_MS);

      expect((await run()).linksExpired).toBe(2);
      const rows = await t.ctx.db.select({ id: requests.id, status: requests.status, closedAt: requests.closedAt }).from(requests);
      const statusOf = (id: string) => rows.find((row) => row.id === id)?.status;
      expect([statusOf(past.id), statusOf(exactly.id), statusOf(fresh.id), statusOf(stopped.id)]).toEqual([
        "expired",
        "expired",
        "live",
        "stopped",
      ]);
      expect(rows.every((row) => row.closedAt === null)).toBe(true);
    });
  });

  describe("transcripts", () => {
    it("deletes a transcript once its purge time (14 days after the interview) has come, and records when", async () => {
      const due = await answeredLink();
      const dueInterview = await makeInterview(t.ctx, due.response, { startedAt: ago(14 * DAY_MS + 5 * MINUTE_MS), endedAt: ago(14 * DAY_MS) });
      const notYet = await answeredLink();
      const notYetInterview = await makeInterview(t.ctx, notYet.response, { startedAt: ago(14 * DAY_MS - HOUR_MS), endedAt: ago(14 * DAY_MS - 2 * HOUR_MS) });

      expect((await run()).transcriptsPurged).toBe(1);
      expect(await interviewRow(t.ctx, dueInterview.id)).toMatchObject({ transcriptEnc: null, transcriptDeletedAt: now() });
      const kept = await interviewRow(t.ctx, notYetInterview.id);
      expect(kept?.transcriptDeletedAt).toBeNull();
      expect(t.ctx.crypto.decryptJson(kept!.transcriptEnc!, { table: "interviews", column: "transcript", id: notYetInterview.id })).toEqual([
        { role: "responder", text: TRANSCRIPT_TEXT },
      ]);
    });

    it("as a safety net, deletes any transcript over 14 days old with no purge time, even of an interview that never ended", async () => {
      const ended = await answeredLink();
      const endedInterview = await makeInterview(t.ctx, ended.response, { startedAt: ago(15 * DAY_MS), endedAt: ago(15 * DAY_MS), purgeAfter: null });
      const neverEnded = await answeredLink();
      const openInterview = await makeInterview(t.ctx, neverEnded.response, { startedAt: ago(15 * DAY_MS), endedAt: null, purgeAfter: null });
      const current = await answeredLink();
      const currentInterview = await makeInterview(t.ctx, current.response, { startedAt: ago(5 * MINUTE_MS), endedAt: null, purgeAfter: null });

      expect((await run()).transcriptsPurged).toBe(2);
      expect((await interviewRow(t.ctx, endedInterview.id))?.transcriptEnc).toBeNull();
      expect((await interviewRow(t.ctx, openInterview.id))?.transcriptEnc).toBeNull();
      expect((await interviewRow(t.ctx, currentInterview.id))?.transcriptEnc).not.toBeNull();
    });

    it("keeps an earlier deletion time when it finds a transcript again", async () => {
      const due = await answeredLink();
      const interview = await makeInterview(t.ctx, due.response, { startedAt: ago(20 * DAY_MS), endedAt: ago(20 * DAY_MS) });
      const earlier = ago(DAY_MS);
      await t.ctx.db.update(interviews).set({ transcriptDeletedAt: earlier }).where(eq(interviews.id, interview.id));

      await run();
      expect(await interviewRow(t.ctx, interview.id)).toMatchObject({ transcriptEnc: null, transcriptDeletedAt: earlier });
    });
  });

  describe("purgeDueTranscripts (run by the once-a-minute sweep)", () => {
    it("deletes a transcript within a minute of its purge time", async () => {
      const answered = await answeredLink();
      const interview = await makeInterview(t.ctx, answered.response, {
        startedAt: ago(14 * DAY_MS),
        endedAt: ago(14 * DAY_MS - 30_000),
        purgeAfter: new Date(now().getTime() + 30_000),
      });

      expect(await purgeDueTranscripts(t.ctx)).toBe(0);
      t.clock.advance(30_000);
      expect(await purgeDueTranscripts(t.ctx)).toBe(1);
      expect((await interviewRow(t.ctx, interview.id))?.transcriptEnc).toBeNull();
    });
  });

  describe("shadow responses (a second device's answers)", () => {
    it("deletes a shadow response, with its interview, transcript and items, once its link is no longer live", async () => {
      const cases = [
        await answeredLink({}, 8 * DAY_MS), // past its 7 days, status not yet updated
        await answeredLink({ status: "expired" }, 8 * DAY_MS),
        await answeredLink({ status: "stopped" }),
        await answeredLink({ status: "wrong_person" }),
        await answeredLink({ status: "withdrawn" }),
      ];
      // The date of the withdrawn link was deleted: its link is detached.
      await t.ctx.db.update(requests).set({ dateId: null }).where(eq(requests.id, cases[4]!.request.id));

      const shadows = [];
      for (const { request } of cases) {
        const shadow = await makeShadow(t.ctx, request);
        const interview = await makeInterview(t.ctx, shadow, { startedAt: ago(2 * HOUR_MS), endedAt: ago(HOUR_MS) });
        await makeItem(t.ctx, shadow.id);
        shadows.push({ ...shadow, interviewId: interview.id });
      }

      const counts = await run();
      expect(counts.shadowResponsesDeleted).toBe(5);
      for (const shadow of shadows) {
        expect(await responseExists(t.ctx, shadow.id)).toBe(false);
        expect(await interviewRow(t.ctx, shadow.interviewId)).toBeUndefined();
      }
      const leftItems = await t.ctx.db.select({ id: themeItems.id }).from(themeItems).where(inArray(themeItems.responseId, shadows.map((s) => s.id)));
      expect(leftItems).toEqual([]);
      // The pooled responses, and what they hold, are untouched.
      for (const { response } of cases) expect(await responseExists(t.ctx, response.id)).toBe(true);
      const pooledItems = await t.ctx.db.select({ id: themeItems.id }).from(themeItems);
      expect(pooledItems).toHaveLength(5);
    });

    it("keeps a live link's shadow response and its quick taps while that device can still chat", async () => {
      // Device 2 sent the quick option after device 1, whose answers are pooled; it may start the chat later.
      const { request, response: pooled } = await answeredLink();
      const tapped = await makeShadow(t.ctx, request);
      const tap = await makeItem(t.ctx, tapped.id);
      // Device 2 on another live link is mid-chat: its interviewer reads its taps on every turn, and
      // its transcript is what it resumes from.
      const other = await answeredLink();
      const chatting = await makeShadow(t.ctx, other.request);
      const chattingTap = await makeItem(t.ctx, chatting.id);
      const openChat = await makeInterview(t.ctx, chatting, { startedAt: ago(2 * MINUTE_MS), endedAt: null });

      const counts = await run();
      expect([counts.shadowResponsesDeleted, counts.shadowLeftoversPurged]).toEqual([0, 0]);
      for (const shadow of [tapped, chatting]) expect(await responseExists(t.ctx, shadow.id)).toBe(true);
      const items = (await t.ctx.db.select({ id: themeItems.id }).from(themeItems)).map((row) => row.id);
      expect(items).toEqual(expect.arrayContaining([tap.id, chattingTap.id]));
      expect(items).toHaveLength(4);
      expect((await interviewRow(t.ctx, openChat.id))?.transcriptEnc).not.toBeNull();
      expect(await t.ctx.db.select().from(themeItems).where(eq(themeItems.responseId, pooled.id))).toHaveLength(1);
    });

    it("removes a live shadow's theme items and transcript once its own chat has ended, keeping its progress", async () => {
      // Device 2 did the quick option and a chat that ended two days ago, while device 1's answers are pooled.
      const { request, response: pooled } = await answeredLink();
      const finished = await makeShadow(t.ctx, request);
      const endedChat = await makeInterview(t.ctx, finished, { startedAt: ago(2 * DAY_MS + 5 * MINUTE_MS), endedAt: ago(2 * DAY_MS) });
      const leftoverItem = await makeItem(t.ctx, finished.id);

      const counts = await run();
      expect(counts.shadowResponsesDeleted).toBe(0);
      expect(counts.shadowLeftoversPurged).toBe(2);

      const [kept] = await t.ctx.db.select().from(responses).where(eq(responses.id, finished.id));
      expect(kept).toMatchObject({ isShadow: true, responderSessionId: finished.sessionId, quickSubmittedAt: expect.any(Date) });
      expect(await interviewRow(t.ctx, endedChat.id)).toMatchObject({ endedAt: ago(2 * DAY_MS), transcriptEnc: null });
      expect(await t.ctx.db.select().from(themeItems).where(eq(themeItems.id, leftoverItem.id))).toEqual([]);
      expect(await t.ctx.db.select().from(themeItems).where(eq(themeItems.responseId, pooled.id))).toHaveLength(1);
    });

    it("deletes a shadow response that no device can reach any more", async () => {
      const request = await link();
      const orphan = await makeShadow(t.ctx, request, { withSession: false });

      expect((await run()).shadowResponsesDeleted).toBe(1);
      expect(await responseExists(t.ctx, orphan.id)).toBe(false);
    });

    it("deletes shadow responses on a link that closes, at the next run", async () => {
      const { request } = await answeredLink();
      const shadow = await makeShadow(t.ctx, request);
      await run();
      expect(await responseExists(t.ctx, shadow.id)).toBe(true);

      t.clock.advanceDays(7);
      await run();
      expect(await responseExists(t.ctx, shadow.id)).toBe(false);
    });
  });

  describe("responses kept out of reports (safety, self-harm)", () => {
    /** A link whose pooled response was excluded with its device's quick tap still on it. */
    async function excludedLink(
      overrides: Parameters<typeof makeRequest>[2] = {},
      createdAgoMs = HOUR_MS,
      reason: "safety" | "self_harm" = "safety",
    ) {
      const request = await link(overrides, createdAgoMs);
      const response = await makeResponse(t.ctx, request, {
        items: [{ code: "positive.easy_to_talk_to", polarity: "positive" }],
        excludedReason: reason,
        safetyFlag: reason === "safety",
        completedAt: null,
        hasContent: false,
      });
      return { request, response: { id: response.id, requestId: request.id }, reason };
    }

    async function itemsOf(responseId: string) {
      return t.ctx.db.select({ id: themeItems.id }).from(themeItems).where(eq(themeItems.responseId, responseId));
    }

    it("keeps their theme items while the link is live and their own chat hasn't ended", async () => {
      // A safety report from another device excluded these: one device has only tapped, one is mid-chat.
      const tapped = await excludedLink();
      const chatting = await excludedLink();
      await makeInterview(t.ctx, chatting.response, { startedAt: ago(2 * MINUTE_MS), endedAt: null });

      expect((await run()).excludedItemsPurged).toBe(0);
      for (const { response } of [tapped, chatting]) expect(await itemsOf(response.id)).toHaveLength(1);
    });

    it("deletes them once the link is no longer live or their own chat has ended, keeping the response", async () => {
      const cases = [
        await excludedLink({}, 8 * DAY_MS), // past its 7 days, status not yet updated
        await excludedLink({ status: "stopped" }),
        await excludedLink({ status: "withdrawn" }),
      ];
      const endedOnSelfHarm = await excludedLink({}, HOUR_MS, "self_harm");
      await makeInterview(t.ctx, endedOnSelfHarm.response, { startedAt: ago(2 * HOUR_MS), endedAt: ago(HOUR_MS) });
      cases.push(endedOnSelfHarm);

      expect((await run()).excludedItemsPurged).toBe(4);
      for (const { response, reason } of cases) {
        expect(await itemsOf(response.id)).toEqual([]);
        const [row] = await t.ctx.db.select().from(responses).where(eq(responses.id, response.id));
        expect(row).toMatchObject({ excludedReason: reason, quickSubmittedAt: expect.any(Date) });
      }
      expect((await run()).excludedItemsPurged).toBe(0);
    });

    it("never touches a response that isn't excluded, or one already in a released report", async () => {
      const closed = await answeredLink({ status: "stopped" });
      const released = await excludedLink({ status: "expired" }, 40 * DAY_MS);
      const reportId = randomUUID();
      await t.ctx.db
        .insert(reports)
        .values({ id: reportId, userId: released.request.userId, period: "2026-10", nResponses: 3, content: {}, releasedAt: ago(30 * DAY_MS) });
      await t.ctx.db.update(responses).set({ reportId }).where(eq(responses.id, released.response.id));

      expect((await run()).excludedItemsPurged).toBe(0);
      expect(await itemsOf(closed.response.id)).toHaveLength(1);
      expect(await itemsOf(released.response.id)).toHaveLength(1);
    });
  });

  describe("paraphrases", () => {
    it("deletes paraphrases at their purge time, and any older than 90 days, keeping the theme codes", async () => {
      const { response } = await answeredLink();
      const interview = await makeInterview(t.ctx, response, { startedAt: ago(100 * DAY_MS), endedAt: ago(100 * DAY_MS) });
      const due = await makeItem(t.ctx, response.id, { interviewId: interview.id, paraphrasePurgeAfter: now() });
      const notYet = await makeItem(t.ctx, response.id, { interviewId: interview.id, paraphrasePurgeAfter: addDays(now(), 1) });
      const unscheduled = await makeItem(t.ctx, response.id, { interviewId: interview.id, paraphrasePurgeAfter: null, createdAt: ago(91 * DAY_MS) });
      await t.ctx.db
        .update(themeItems)
        .set({ paraphraseEnc: t.ctx.crypto.encrypt(PARAPHRASE_TEXT, { table: "theme_items", column: "paraphrase", id: unscheduled.id }) })
        .where(eq(themeItems.id, unscheduled.id));

      expect((await run()).paraphrasesPurged).toBe(2);
      const rows = await t.ctx.db.select({ id: themeItems.id, paraphraseEnc: themeItems.paraphraseEnc, code: themeItems.code }).from(themeItems);
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(due.id)).toMatchObject({ paraphraseEnc: null, code: "conversation.work_talk" });
      expect(byId.get(unscheduled.id)).toMatchObject({ paraphraseEnc: null, code: "conversation.work_talk" });
      expect(byId.get(notYet.id)?.paraphraseEnc).not.toBeNull();
      expect(rows).toHaveLength(4);
    });
  });

  describe("safety cases", () => {
    async function safetyReport(spec: { status?: "open" | "closed"; createdAt?: Date; purgeAfter?: Date }) {
      const id = randomUUID();
      const createdAt = spec.createdAt ?? ago(DAY_MS);
      await t.ctx.db.insert(safetyReports).values({
        id,
        requestId: null,
        userId: null,
        source: "form",
        category: "felt_unsafe",
        detailsEnc: t.ctx.crypto.encrypt("He followed me to my car", { table: "safety_reports", column: "details", id }),
        transcriptEnc: t.ctx.crypto.encryptJson([{ role: "responder", text: TRANSCRIPT_TEXT }], { table: "safety_reports", column: "transcript", id }),
        status: spec.status ?? "open",
        createdAt,
        resolvedAt: spec.status === "closed" ? ago(HOUR_MS) : null,
        contentPurgeAfter: spec.purgeAfter ?? addDays(createdAt, 90),
      });
      return id;
    }

    it("deletes a case's content when it closes and at its purge time, but keeps the case for moderation", async () => {
      const open = await safetyReport({});
      const closed = await safetyReport({ status: "closed" });
      const purgeTime = await safetyReport({ purgeAfter: now() });
      const overdue = await safetyReport({ createdAt: ago(91 * DAY_MS), purgeAfter: addDays(now(), 30) });

      expect((await run()).safetyCasesPurged).toBe(3);
      const rows = await t.ctx.db.select().from(safetyReports);
      const byId = new Map(rows.map((row) => [row.id, row]));
      for (const id of [closed, purgeTime, overdue]) {
        expect(byId.get(id)).toMatchObject({ detailsEnc: null, transcriptEnc: null, contentDeletedAt: now() });
      }
      expect(byId.get(open)).toMatchObject({ contentDeletedAt: null, status: "open" });
      expect(byId.get(open)?.detailsEnc).not.toBeNull();
      expect(byId.get(overdue)?.status).toBe("open");
      expect(rows).toHaveLength(4);
    });

    it("records the deletion time for a closed case that had no content", async () => {
      const id = await safetyReport({ status: "closed" });
      await t.ctx.db.update(safetyReports).set({ detailsEnc: null, transcriptEnc: null }).where(eq(safetyReports.id, id));
      expect((await run()).safetyCasesPurged).toBe(1);
      expect((await run()).safetyCasesPurged).toBe(0);
    });
  });

  describe("sign-in rows", () => {
    it("deletes sign-in links a day after they were used or expired, and expired sessions", async () => {
      const magicLink = async (spec: { usedAt?: Date; expiresAt: Date }) => {
        const id = randomUUID();
        await t.ctx.db.insert(authMagicLinks).values({
          id,
          tokenHash: hashToken(randomToken()),
          email: "someone@example.com",
          purpose: "requester",
          expiresAt: spec.expiresAt,
          usedAt: spec.usedAt ?? null,
          createdAt: ago(2 * DAY_MS),
        });
        return id;
      };
      const usedLongAgo = await magicLink({ usedAt: ago(25 * HOUR_MS), expiresAt: ago(25 * HOUR_MS - 10 * MINUTE_MS) });
      const usedRecently = await magicLink({ usedAt: ago(HOUR_MS), expiresAt: new Date(now().getTime() + 5 * MINUTE_MS) });
      const expiredLongAgo = await magicLink({ expiresAt: ago(25 * HOUR_MS) });
      const expiredRecently = await magicLink({ expiresAt: ago(HOUR_MS) });

      const user = await makeUser(t.ctx);
      const session = async (expiresAt: Date) => {
        const id = randomUUID();
        await t.ctx.db.insert(authSessions).values({ id, tokenHash: hashToken(randomToken()), userId: user.id, createdAt: ago(DAY_MS), expiresAt });
        return id;
      };
      const expiredSession = await session(ago(MINUTE_MS));
      const liveSession = await session(addDays(now(), 1));

      const counts = await run();
      expect([counts.magicLinksDeleted, counts.sessionsDeleted]).toEqual([2, 1]);
      const links = (await t.ctx.db.select({ id: authMagicLinks.id }).from(authMagicLinks)).map((row) => row.id).sort();
      expect(links).toEqual([usedRecently, expiredRecently].sort());
      expect(links).not.toContain(usedLongAgo);
      expect(links).not.toContain(expiredLongAgo);
      const sessions = (await t.ctx.db.select({ id: authSessions.id }).from(authSessions)).map((row) => row.id);
      expect(sessions).toEqual([liveSession]);
      expect(sessions).not.toContain(expiredSession);
    });
  });

  describe("jobs", () => {
    it("deletes done and failed jobs 45 days after they finished, never a queued or running one", async () => {
      const job = async (status: "queued" | "running" | "done" | "failed", finishedAgoDays: number | null) => {
        const id = randomUUID();
        await t.ctx.db.insert(jobs).values({
          id,
          kind: "sweep_stale_interviews",
          payload: {},
          runAt: ago(100 * DAY_MS),
          status,
          attempts: 1,
          lockedAt: status === "running" ? ago(100 * DAY_MS) : null,
          createdAt: ago(100 * DAY_MS),
          finishedAt: finishedAgoDays === null ? null : ago(finishedAgoDays * DAY_MS),
        });
        return id;
      };
      await job("done", 46);
      await job("failed", 46);
      const recent = await job("done", 44);
      const queued = await job("queued", null);
      const running = await job("running", null);

      expect((await run()).jobsDeleted).toBe(2);
      const left = (await t.ctx.db.select({ id: jobs.id }).from(jobs)).map((row) => row.id).sort();
      expect(left).toEqual([recent, queued, running].sort());
    });
  });

  describe("the run as a whole", () => {
    it("queues the no-reply reminders first", async () => {
      vi.mocked(queueNoReplyReminders).mockResolvedValue(3);
      expect((await run()).remindersQueued).toBe(3);
      expect(queueNoReplyReminders).toHaveBeenCalledWith(t.ctx);
    });

    it("is idempotent: a second run finds nothing left to do", async () => {
      await answeredLink({}, 8 * DAY_MS);
      const { response } = await answeredLink();
      await makeInterview(t.ctx, response, { startedAt: ago(15 * DAY_MS), endedAt: ago(15 * DAY_MS) });
      const closed = await link({ status: "stopped" });
      await makeShadow(t.ctx, closed);

      const first = await run();
      expect(first.linksExpired + first.transcriptsPurged + first.shadowResponsesDeleted).toBe(3);
      expect(Object.values(await run()).every((count) => count === 0)).toBe(true);
    });

    it("runs every step even when one fails, then fails so the job is retried", async () => {
      vi.mocked(queueNoReplyReminders).mockRejectedValue(new TypeError("reminder query broke"));
      const expiring = await link({}, 8 * DAY_MS);

      const error = await run().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MaintenanceIncompleteError);
      expect((error as MaintenanceIncompleteError).failedSteps).toEqual(["reminders"]);
      const [row] = await t.ctx.db.select({ status: requests.status }).from(requests).where(eq(requests.id, expiring.id));
      expect(row?.status).toBe("expired");
      const failure = t.logger.entries.find((entry) => entry.event === "daily_maintenance_step_failed");
      expect(failure?.fields).toEqual({ day: DAY, step: "reminders", error_name: "TypeError" });
    });

    it("logs counts under neutral names, and no content", async () => {
      const { response } = await answeredLink();
      await makeInterview(t.ctx, response, { startedAt: ago(15 * DAY_MS), endedAt: ago(15 * DAY_MS) });
      await run();

      const done = t.logger.entries.find((entry) => entry.event === "daily_maintenance_done");
      expect(done?.fields).toMatchObject({ day: DAY, interviews_purged: 1, excluded_items_purged: 0, failed_steps: 0 });
      expect(Object.keys(done!.fields)).toHaveLength(13);
      for (const [key, value] of Object.entries(done!.fields)) if (key !== "day") expect(typeof value).toBe("number");
      const logged = JSON.stringify(t.logger.entries);
      for (const text of [TRANSCRIPT_TEXT, PARAPHRASE_TEXT, "Sam, Nov 1"]) expect(logged).not.toContain(text);
    });

    it("never deletes a requester's dates or pooled responses", async () => {
      const { response } = await answeredLink({ status: "stopped" }, 30 * DAY_MS);
      await run();
      expect(await responseExists(t.ctx, response.id)).toBe(true);
      expect(await t.ctx.db.select({ id: dates.id }).from(dates)).toHaveLength(1);
    });
  });
});

describe("short-lived rows (every job tick)", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  });
  beforeEach(async () => {
    await t.reset(NOW);
  });
  afterAll(async () => {
    await t.close();
  });

  it("keeps deleting the other tables when one delete fails, and logs only which one", async () => {
    await t.ctx.db.insert(rateLimitBuckets).values({ key: "test:ended", count: 1, resetAt: t.clock.now() });
    await t.ctx.db.insert(llmCallCounters).values({ hour: addDays(t.clock.now(), -8), calls: 1 });
    // A database that refuses deletes from the rate-limit table only.
    const db = new Proxy(t.ctx.db, {
      get(target, property, receiver) {
        if (property !== "delete") return Reflect.get(target, property, receiver);
        return (table: unknown) => {
          if (table === rateLimitBuckets) throw new RangeError("refused");
          return target.delete(table as typeof llmCallCounters);
        };
      },
    });

    expect(await purgeShortLivedRows({ ...t.ctx, db })).toEqual({ rateLimitBuckets: 0, groupingSignals: 0, llmCallCounters: 1 });
    expect(t.logger.entries).toEqual([
      { level: "warn", event: "short_lived_purge_failed", fields: { table: "rateLimitBuckets", error_name: "RangeError" } },
    ]);
    // Left for the next tick.
    expect(await purgeShortLivedRows(t.ctx)).toMatchObject({ rateLimitBuckets: 1 });
  });
});
