import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  asksWhen,
  didntWorkGroups,
  directPicks,
  showsSafetyNudge,
  stepCount,
  togglePick,
  workedOptions,
} from "@/app/r/_components/quick-options";
import { inactiveScreenFor } from "@/app/r/_components/inactive";
import { apiTransport, previewQuestions, previewTransport } from "@/app/r/_components/transport";
import { CONSENT_VERSION, interviewClosing, interviewOpening, QUICK_GROUP_LABELS, QUICK_SAFETY_NUDGE_CODES } from "@/lib/copy";
import type { ResponderContext } from "@/lib/domain";
import { createTestContext, type TestContext } from "../../helpers/context";
import { useContextForRoutes } from "../../helpers/http";
import { Device, makeLink, QUICK, resetAll } from "./support";

describe("the quick option's options", () => {
  it("offers every positive line as a 'worked' chip", () => {
    const options = workedOptions();
    expect(options).toHaveLength(18);
    expect(options.map((option) => option.label)).toEqual(expect.arrayContaining(["Easy to talk to", "Good listener", "Lots in common"]));
  });

  it("shows 10 tiles: the 8 named groups in the spec's order, then the two direct picks", () => {
    const groups = didntWorkGroups("single_date");
    expect(groups.map((group) => group.label)).toEqual([
      "Conversation",
      "Energy and confidence",
      "Looks and style",
      "Planning",
      "Romantic pace",
      "Interest in me",
      "Texting after",
      "Fit",
    ]);
    expect(groups.map((group) => group.label)).toEqual(Object.values(QUICK_GROUP_LABELS));
    expect(directPicks().map((option) => option.label)).toEqual([
      "No spark, nothing specific",
      "My own situation (timing, not ready, someone else)",
    ]);
    expect(groups.length + directPicks().length).toBe(10);
    for (const group of groups) expect(group.options.length).toBeGreaterThan(0);
  });

  it("words lines from the responder's side: 'me', never 'them'", () => {
    const labels = didntWorkGroups("ended_after_dates").flatMap((group) => group.options.map((option) => option.label));
    expect(labels).toEqual(
      expect.arrayContaining(["Asked few questions about me", "Style didn't work for me", "Left the planning to me", "Seemed uninterested in me"]),
    );
    for (const label of [...labels, ...workedOptions().map((option) => option.label)]) expect(label).not.toMatch(/\bthem\b/);
  });

  it("offers 'Didn't follow up' only for a link made for an ending", () => {
    const codes = (context: ResponderContext) => didntWorkGroups(context).flatMap((group) => group.options.map((option) => option.code));
    expect(codes("single_date")).not.toContain("followup.none");
    expect(codes("ended_after_dates")).toContain("followup.none");
  });

  it("asks 'when' only for a single date with a 'didn't work' pick other than 'My own situation' alone", () => {
    expect(asksWhen("single_date", [])).toBe(false);
    expect(asksWhen("single_date", ["other.external"])).toBe(false);
    expect(asksWhen("single_date", ["other.external", "other.no_spark"])).toBe(true);
    expect(asksWhen("single_date", ["conversation.work_talk"])).toBe(true);
    expect(asksWhen("ended_after_dates", ["conversation.work_talk"])).toBe(false);
    expect(stepCount("single_date")).toBe(3);
    expect(stepCount("ended_after_dates")).toBe(2);
  });

  it("counts 'when' as a step only while it can still be asked, so step 2's Send never sits under '2 of 3'", () => {
    // Step 1: not known yet, so a single date shows three.
    expect(stepCount("single_date", true, [])).toBe(3);
    // Step 2 with nothing picked, or only "My own situation": Send ends the flow there.
    expect(stepCount("single_date", false, [])).toBe(2);
    expect(stepCount("single_date", false, ["other.external"])).toBe(2);
    // A pick that "when" asks about brings the third step back.
    expect(stepCount("single_date", false, ["conversation.work_talk"])).toBe(3);
    for (const onFirstStep of [true, false]) expect(stepCount("ended_after_dates", onFirstStep, ["conversation.work_talk"])).toBe(2);
  });

  it("offers the private safety report after a pace or pressure tap only", () => {
    for (const code of QUICK_SAFETY_NUDGE_CODES) expect(showsSafetyNudge(["fit.age", code])).toBe(true);
    expect(showsSafetyNudge(["pace.too_slow", "conversation.phone", "other.no_spark"])).toBe(false);
  });

  it("toggles picks without ever passing the limit", () => {
    expect(togglePick([], "a", 3)).toEqual(["a"]);
    expect(togglePick(["a", "b", "c"], "d", 3)).toEqual(["a", "b", "c"]);
    expect(togglePick(["a", "b", "c"], "b", 3)).toEqual(["a", "c"]);
  });
});

describe("every option the screens offer is one the server accepts", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
    useContextForRoutes(t.ctx);
  });
  beforeEach(async () => {
    await resetAll(t);
  });
  afterAll(async () => {
    await t.close();
  });

  async function sendInChunks(context: ResponderContext, list: "worked" | "didntWork", codes: string[]) {
    for (let i = 0; i < codes.length; i += 3) {
      const link = await makeLink(t, { context });
      const device = new Device(link.token);
      await device.consent();
      const chunk = codes.slice(i, i + 3);
      const body = { worked: list === "worked" ? chunk : [], didntWork: list === "didntWork" ? chunk : [], when: null };
      const res = await device.call("quick", body);
      expect(res.status, `${context} ${list} ${chunk.join(",")}`).toBe(200);
    }
  }

  for (const context of ["single_date", "ended_after_dates"] as const) {
    it(`for a ${context} link`, async () => {
      await sendInChunks(context, "worked", workedOptions().map((option) => option.code));
      const negatives = [...didntWorkGroups(context).flatMap((group) => group.options), ...directPicks()].map((option) => option.code);
      await sendInChunks(context, "didntWork", negatives);
    });
  }
});

describe("the preview transport", () => {
  const fetchSpy = vi.fn(async () => {
    throw new Error("the preview must never call the network");
  });
  beforeEach(() => {
    fetchSpy.mockClear();
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const subject = { firstName: "Alex", pronoun: "they" as const, context: "single_date" as const };

  it("answers every call locally and never touches the network", async () => {
    const preview = previewTransport(subject, 0);
    expect(await preview.consent(true)).toEqual({ ok: true });
    expect(await preview.consent(false)).toEqual({ ended: "under_18" });
    await preview.sendQuick({ worked: ["positive.fun"], didntWork: [], when: null });
    await preview.close("stop");
    await preview.close("wrong_person");
    await preview.reportSafety({ category: "other", details: "test" });
    expect(await preview.endChat()).toMatchObject({ ended: true, endKind: "closing" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("walks the script's questions, then closes with the fixed closing", async () => {
    const preview = previewTransport(subject, 0);
    const questions = previewQuestions(subject);
    expect(await preview.startChat()).toEqual({
      messages: [
        { role: "interviewer", text: interviewOpening("Alex", "single_date") },
        { role: "interviewer", text: questions[0] },
      ],
      ended: false,
      endKind: null,
    });
    for (const question of questions.slice(1)) {
      expect((await preview.sendAnswer("An answer.")).messages).toEqual([{ role: "interviewer", text: question }]);
    }
    expect(await preview.sendAnswer("Last answer.")).toEqual({
      messages: [{ role: "interviewer", text: interviewClosing("Alex") }],
      ended: true,
      endKind: "closing",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("stops when the owner types done", async () => {
    const preview = previewTransport({ ...subject, context: "ended_after_dates" }, 0);
    const start = await preview.startChat();
    expect(start.messages[1]!.text).toBe("What was the best part of your time together?");
    for (const done of ["done", " Done. ", "'done'"]) {
      expect(await preview.sendAnswer(done)).toMatchObject({ ended: true, endKind: "closing" });
    }
    expect((await preview.sendAnswer("I'm not done yet")).ended).toBe(false);
  });
});

describe("the API transport", () => {
  const calls: { url: string; init: RequestInit }[] = [];
  beforeEach(() => {
    calls.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ ok: true, messages: [], ended: false, endKind: null }), { status: 200 });
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts each action to its route under /api/r/{token}, same-origin", async () => {
    const api = apiTransport("tok_en-123", CONSENT_VERSION);
    await api.consent(true);
    await api.sendQuick({ worked: ["positive.fun"], didntWork: [], when: null });
    await api.startChat();
    await api.sendAnswer("Hello");
    await api.endChat();
    await api.close("stop");
    await api.reportSafety({ category: "other" });

    expect(calls.map((call) => [call.init.method, call.url])).toEqual([
      ["POST", "/api/r/tok_en-123/consent"],
      ["POST", "/api/r/tok_en-123/quick"],
      ["POST", "/api/r/tok_en-123/interview"],
      ["POST", "/api/r/tok_en-123/interview/message"],
      ["POST", "/api/r/tok_en-123/interview/end"],
      ["POST", "/api/r/tok_en-123/close"],
      ["POST", "/api/r/tok_en-123/safety"],
    ]);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ ageConfirmed: true, consentVersion: CONSENT_VERSION });
    expect(JSON.parse(calls[3]!.init.body as string)).toEqual({ text: "Hello" });
    expect(JSON.parse(calls[5]!.init.body as string)).toEqual({ reason: "stop" });
    for (const call of calls) expect(call.init.credentials).toBe("same-origin");
  });
});

describe("the page for a call refused because the link isn't live", () => {
  const EXPIRES_AT = "2026-11-09T15:00:00.000Z";
  const before = Date.parse(EXPIRES_AT) - 60_000;
  const after = Date.parse(EXPIRES_AT) + 60_000;

  it("is the one the server named, whatever the device's clock says", () => {
    // A device whose clock is behind (or a test clock jumped ahead) still shows "expired"...
    expect(inactiveScreenFor({ state: "expired" }, EXPIRES_AT, before)).toBe("expired");
    // ...and a device whose clock is ahead still shows "closed" for a stopped link.
    expect(inactiveScreenFor({ state: "closed" }, EXPIRES_AT, after)).toBe("closed");
  });

  it("falls back on the device's clock only when the refusal doesn't say", () => {
    for (const details of [{}, { state: "live" }, { state: 7 }, { state: null }]) {
      expect(inactiveScreenFor(details, EXPIRES_AT, before)).toBe("closed");
      expect(inactiveScreenFor(details, EXPIRES_AT, after)).toBe("expired");
    }
    expect(inactiveScreenFor({}, EXPIRES_AT, Date.parse(EXPIRES_AT))).toBe("expired");
  });

  describe("named by the API", () => {
    let t: TestContext;
    beforeAll(async () => {
      t = await createTestContext();
    });
    beforeEach(async () => {
      await resetAll(t);
      useContextForRoutes(t.ctx);
    });
    afterAll(async () => {
      await t.close();
    });

    it("in every refusal for an expired or a closed link, read the way the page reads it", async () => {
      // The device's clock is years behind: only the server's answer can say "expired".
      const deviceNow = Date.parse("2020-01-01T00:00:00.000Z");
      const live = await makeLink(t);
      const device = new Device(live.token);
      expect((await device.consent()).status).toBe(200);
      t.clock.set(live.expiresAt);
      const expired = await device.call("quick", QUICK);
      expect(expired.status).toBe(410);
      expect(inactiveScreenFor(expired.json.error, live.expiresAt.toISOString(), deviceNow)).toBe("expired");

      const stopped = await makeLink(t);
      expect((await new Device(stopped.token).call("close", { reason: "stop" })).status).toBe(200);
      const closed = await new Device(stopped.token).consent();
      expect(closed.json.error).toMatchObject({ code: "gone", state: "closed" });
      expect(inactiveScreenFor(closed.json.error, stopped.expiresAt.toISOString(), after)).toBe("closed");
    });
  });
});
