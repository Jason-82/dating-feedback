import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { jobs, responses, themeItems } from "@/server/db/schema";
import { endInterview, startInterview, submitAnswer } from "@/server/interview/service";
import { runDueJobs } from "@/server/jobs/runner";
import { scheduleDueWork } from "@/server/jobs/scheduler";
import { prepareInterviewStart, prepareInterviewTurn } from "@/server/responder/claim";
import { closeLink } from "@/server/responder/close";
import { fileSafetyReport } from "@/server/responder/safety-form";
import { submitQuick } from "@/server/responder/quick";
import { getResponderState } from "@/server/responder/state";
import { runDailyMaintenance } from "@/server/retention/maintenance";
import type { QuickBody } from "@/lib/contracts";
import { createTestContext, type TestContext } from "../helpers/context";
import { replyJson } from "../interview/helpers";
import { consent, makeLink, resetTestState, type TestLink } from "../responder/support";

/**
 * What a device sees, including what its interviewer knows (the quick taps read on every turn), may
 * depend only on what that device did: never on whether another device answered first, filed a
 * safety report or had its chat flagged (CLAUDE.md invariants 3 and 7). Each test drives the real
 * responder, interview and maintenance services; the link is live throughout unless a test closes it.
 */

const TAPS: QuickBody = { worked: ["positive.easy_to_talk_to"], didntWork: ["conversation.work_talk"], when: null };
const TAPPED_LINES = "They tapped as working: Easy to talk to. They tapped as not working: Talked about work a lot.";
const MORNING = "2026-11-02T10:00:00.000Z";
const AFTER_DAILY_RUN = "2026-11-02T15:00:30.000Z";

describe("a device's own answers stay for its own chat", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext({ now: MORNING });
  });
  beforeEach(async () => {
    await resetTestState(t);
    t.llm.setHandler("interview_turn", () => replyJson({ message: "What made that good?", topic: 1, is_probe: true }));
  });
  afterAll(async () => {
    await t.close();
  });

  async function responseOf(link: TestLink, isShadow: boolean) {
    const [row] = await t.ctx.db
      .select()
      .from(responses)
      .where(and(eq(responses.requestId, link.requestId), eq(responses.isShadow, isShadow)));
    return row;
  }

  async function itemCount(responseId: string) {
    return (await t.ctx.db.select().from(themeItems).where(eq(themeItems.responseId, responseId))).length;
  }

  /** A device confirms 18+ and sends the quick option; returns its resume token. */
  async function deviceThatTapped(link: TestLink): Promise<string> {
    const resumeToken = await consent(t.ctx, link.token);
    await submitQuick(t.ctx, link.token, { resumeToken }, TAPS);
    return resumeToken;
  }

  /** The device starts the chat and answers once; returns the system prompt of that model turn. */
  async function chatPrompt(link: TestLink, resumeToken: string): Promise<string> {
    const { participants } = await prepareInterviewStart(t.ctx, link.token, { resumeToken });
    await startInterview(t.ctx, participants);
    const turn = await prepareInterviewTurn(t.ctx, link.token, { resumeToken });
    const before = t.llm.calls.length;
    await submitAnswer(t.ctx, turn.participants, "The walk by the river was lovely.");
    const call = t.llm.calls.slice(before).find((entry) => entry.purpose === "interview_turn");
    if (!call) throw new Error("the answer reached no model turn");
    return call.system;
  }

  /** The 15:00 UTC run as in production: the scheduler queues it and the worker runs it. */
  async function dailyRunAt(at: string) {
    t.clock.set(at);
    await scheduleDueWork(t.ctx);
    await runDueJobs(t.ctx);
    const [run] = await t.ctx.db.select().from(jobs).where(eq(jobs.kind, "daily_maintenance"));
    expect(run?.status).toBe("done");
  }

  const stateOf = (link: TestLink, resumeToken: string) => getResponderState(t.ctx, link.token, { resumeToken });

  describe("a second device (shadow response)", () => {
    it("keeps its quick taps through the daily run while the link is live, so its chat matches the first device's", async () => {
      const link = await makeLink(t.ctx);
      const first = await deviceThatTapped(link);
      const second = await deviceThatTapped(link);
      const shadow = (await responseOf(link, true))!;

      await dailyRunAt(AFTER_DAILY_RUN);
      expect(await itemCount(shadow.id)).toBe(2);
      expect(await stateOf(link, second)).toEqual(await stateOf(link, first));

      t.clock.set("2026-11-02T15:30:00.000Z");
      const firstPrompt = await chatPrompt(link, first);
      expect(firstPrompt).toContain(TAPPED_LINES);
      expect(await chatPrompt(link, second)).toBe(firstPrompt);
    });

    it.each(["expires", "is stopped"] as const)("loses its answers at the first daily run after the link %s", async (how) => {
      const link = await makeLink(t.ctx);
      const first = await deviceThatTapped(link);
      await deviceThatTapped(link);
      const shadow = (await responseOf(link, true))!;
      const pooled = (await responseOf(link, false))!;

      if (how === "is stopped") await closeLink(t.ctx, link.token, { resumeToken: first }, "stop");
      else t.clock.set(link.expiresAt);
      await runDailyMaintenance(t.ctx, t.clock.now().toISOString().slice(0, 10));

      expect(await responseOf(link, true)).toBeUndefined();
      expect(await itemCount(shadow.id)).toBe(0);
      expect(await itemCount(pooled.id)).toBe(2);
    });

    it("sees the same screens on reload as a first device once its own chat has ended, before and after the daily run", async () => {
      const link = await makeLink(t.ctx);
      const devices = [await deviceThatTapped(link), await deviceThatTapped(link)];
      for (const resumeToken of devices) {
        await chatPrompt(link, resumeToken);
        await endInterview(t.ctx, (await prepareInterviewTurn(t.ctx, link.token, { resumeToken })).participants);
      }
      const states = () => Promise.all(devices.map((resumeToken) => stateOf(link, resumeToken)));

      const [firstBefore, secondBefore] = await states();
      expect(firstBefore).toMatchObject({ state: "live", session: { quickSubmitted: true, interview: "ended" } });
      expect(secondBefore).toEqual(firstBefore);

      // Nothing can read the second device's taps any more (the quick option can't follow a chat), so they go.
      await runDailyMaintenance(t.ctx, "2026-11-02");
      expect(await itemCount((await responseOf(link, true))!.id)).toBe(0);
      expect(await states()).toEqual([firstBefore, firstBefore]);
    });
  });

  describe("a device whose response another device's report keeps out of reports", () => {
    type Between = "nothing" | "safety_form" | "flagged_second_chat";

    /** This device taps first (it owns the pooled response), something may happen elsewhere, a daily run passes, then it chats. */
    async function scenario(between: Between) {
      await resetTestState(t);
      t.clock.set(MORNING);
      const link = await makeLink(t.ctx);
      const mine = await deviceThatTapped(link);
      const stateBefore = await stateOf(link, mine);

      t.clock.set("2026-11-03T12:00:00.000Z");
      if (between === "safety_form") {
        await fileSafetyReport(t.ctx, link.token, {}, { category: "pressure_or_coercion" });
      } else if (between === "flagged_second_chat") {
        const other = await consent(t.ctx, link.token);
        const { participants } = await prepareInterviewStart(t.ctx, link.token, { resumeToken: other });
        await startInterview(t.ctx, participants);
        const turn = await prepareInterviewTurn(t.ctx, link.token, { resumeToken: other });
        expect((await submitAnswer(t.ctx, turn.participants, "He wouldn't let me leave his car")).endKind).toBe("safety");
      }
      await dailyRunAt("2026-11-03T15:00:30.000Z");

      const pooled = (await responseOf(link, false))!;
      return {
        excludedReason: pooled.excludedReason,
        items: await itemCount(pooled.id),
        stateBefore,
        stateAfter: await stateOf(link, mine),
        prompt: await chatPrompt(link, mine),
      };
    }

    it.each(["safety_form", "flagged_second_chat"] as const)("keeps its taps and chat exactly as they were after a %s", async (between) => {
      const control = await scenario("nothing");
      expect(control).toMatchObject({ excludedReason: null, items: 2 });
      expect(control.prompt).toContain(TAPPED_LINES);

      const changed = await scenario(between);
      expect(changed).toMatchObject({ excludedReason: "safety", items: 2 });
      expect(changed.stateBefore).toEqual(control.stateBefore);
      expect(changed.stateAfter).toEqual(control.stateAfter);
      expect(changed.prompt).toBe(control.prompt);
    });
  });

  it("still deletes a device's answers at once when its own chat ends on signs of a minor", async () => {
    const link = await makeLink(t.ctx);
    const resumeToken = await deviceThatTapped(link);
    const { participants } = await prepareInterviewStart(t.ctx, link.token, { resumeToken });
    await startInterview(t.ctx, participants);
    const turn = await prepareInterviewTurn(t.ctx, link.token, { resumeToken });

    expect((await submitAnswer(t.ctx, turn.participants, "I'm 16 btw")).endKind).toBe("minor");
    const response = (await responseOf(link, false))!;
    expect(response).toMatchObject({ excludedReason: "minor", minorFlag: true, quickStage: null, turningPointStage: null });
    expect(await itemCount(response.id)).toBe(0);
    expect(await stateOf(link, resumeToken)).toMatchObject({ session: { interview: "ended" } });
  });
});
