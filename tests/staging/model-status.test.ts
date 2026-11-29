import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "@/server/clock";
import { TEST_MODEL_CATALOG } from "@/server/config";
import { llmCallCounters, staffAccessLog, testLlmCalls } from "@/server/db/schema";
import { callHourOf, callLimitFor } from "@/server/llm/ceiling";
import type { LlmJsonResult } from "@/server/llm/types";
import { offsetClockOf } from "@/server/staging";
import { checkModelNow, getModelStatus, MODEL_CHECK_MAX_TOKENS, MODEL_CHECK_SYSTEM, MODEL_CHECK_USER } from "@/server/staging/ai/model-status";
import { LLM_PURPOSES, TEST_TOOLS, type LlmConfigProblem, type LlmPurpose } from "@/lib/domain";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { makeStaff } from "../helpers/fixtures";

/**
 * "Is the AI answering?" (src/server/staging/ai/model-status.ts): every headline, read from the
 * content-free call log as rows say it went; which questions responders get; the hour of the ceiling
 * on the test clock; and "Check the model now", which makes exactly one counted call with fixed words.
 */

const NOW = "2026-11-20T10:30:00.000Z";
const MAX_CALLS = 20;
const HAIKU_LIKE = TEST_MODEL_CATALOG.find((spec) => !spec.serverSideFallback)!;
const NEEDS_RETENTION = TEST_MODEL_CATALOG.find((spec) => spec.needsDataRetention)!;
const DEFAULT = TEST_MODEL_CATALOG[0]!;

type Seed = {
  purpose?: LlmPurpose;
  outcome?: "ok" | Exclude<LlmJsonResult, { ok: true }>["reason"];
  model?: string;
  /** Minutes before NOW (real time). */
  minutesAgo: number;
  configProblem?: LlmConfigProblem;
  httpStatus?: number;
  latencyMs?: number;
  tokens?: { input: number; output: number };
};

describe("the model status", () => {
  let s: StagingTestContext;
  let staff: Awaited<ReturnType<typeof makeStaff>>;
  beforeAll(async () => {
    s = await createStagingTestContext({ now: NOW, env: { LLM_MAX_CALLS_PER_HOUR: String(MAX_CALLS) } });
  });
  beforeEach(async () => {
    await s.reset(NOW);
    staff = await makeStaff(s.ctx);
  });
  afterAll(async () => {
    await s.close();
  });

  async function seed(...calls: Seed[]) {
    for (const call of calls) {
      await s.ctx.db.insert(testLlmCalls).values({
        id: randomUUID(),
        calledAt: new Date(new Date(NOW).getTime() - call.minutesAgo * MINUTE_MS),
        purpose: call.purpose ?? "interview_turn",
        model: call.model ?? DEFAULT.id,
        servedModel: call.outcome === undefined || call.outcome === "ok" ? (call.model ?? DEFAULT.id) : null,
        effort: "low",
        outcome: call.outcome ?? "ok",
        configProblem: call.configProblem ?? null,
        httpStatus: call.httpStatus ?? null,
        latencyMs: call.latencyMs ?? 900,
        inputTokens: call.tokens?.input ?? null,
        outputTokens: call.tokens?.output ?? null,
        cacheReadTokens: call.tokens ? 0 : null,
        cacheWriteTokens: call.tokens ? 0 : null,
      });
    }
  }

  async function countThisHour(calls: number) {
    await s.ctx.db.insert(llmCallCounters).values({ hour: callHourOf(s.ctx.clock.now()), calls });
  }

  const status = () => getModelStatus(s.ctx, staff);

  it("says none when nothing called the model in the last 14 days, and re-runs never speak for the app", async () => {
    expect((await status()).headline).toEqual({ code: "none", call: null, failures: null, needsDataRetention: false });
    await seed(
      { minutesAgo: TEST_TOOLS.callLogDays * 24 * 60 + 1, outcome: "config_error", configProblem: "billing" },
      { purpose: "extraction_experiment", minutesAgo: 5, outcome: "provider_error", httpStatus: 500 },
    );
    const read = await status();
    expect(read.headline.code).toBe("none");
    expect(read.responders).toBe("unknown");
    // The re-run is still in the log and in its own line.
    expect(read.recent.map((call) => call.purpose)).toEqual(["extraction_experiment"]);
  });

  it("says the AI is answering from the newest call that worked, with that call", async () => {
    await seed({ minutesAgo: 30, outcome: "timeout" }, { minutesAgo: 3, latencyMs: 1234 });
    const { headline, responders } = await status();
    expect(headline).toMatchObject({ code: "ok", failures: { failed: 1, of: 2 }, needsDataRetention: false });
    expect(headline.call).toMatchObject({ purpose: "interview_turn", outcome: "ok", latencyMs: 1234, model: DEFAULT.id, modelLabel: DEFAULT.label });
    expect(responders).toBe("ai");
  });

  it("names a refused setup first, whatever came before", async () => {
    await seed({ minutesAgo: 10 }, { minutesAgo: 2, purpose: "extraction", outcome: "config_error", configProblem: "spend_limit", httpStatus: 429 });
    const { headline, responders } = await status();
    expect(headline.code).toBe("config_error");
    expect(headline.call).toMatchObject({ outcome: "config_error", configProblem: "spend_limit", httpStatus: 429 });
    // The newest chat question was the AI's.
    expect(responders).toBe("ai");
  });

  it("says the hour's calls are used up while chats are still refused, and moves on once the hour has room", async () => {
    await seed({ minutesAgo: 20 }, { minutesAgo: 1, outcome: "over_budget", latencyMs: 0 });
    await countThisHour(callLimitFor("interview_turn", MAX_CALLS));
    let read = await status();
    expect(read.headline.code).toBe("over_budget");
    expect(read.headline.call?.outcome).toBe("over_budget");
    expect(read.responders).toBe("script");
    expect(read.hour.calls).toBe(read.hour.interviewLimit);

    // A new hour on the test clock: the count is back under the limit, so the call that reached the model decides.
    offsetClockOf(s.ctx).adopt(HOUR_MS);
    read = await status();
    expect(read.hour.calls).toBe(0);
    expect(read.headline.code).toBe("ok");
    expect(read.headline.call?.outcome).toBe("ok");
    expect(read.responders).toBe("ai");
  });

  it("calls the AI unreliable when 3 of the last 10 calls that reached it failed, and counts no refused-by-the-ceiling call", async () => {
    await seed(
      { minutesAgo: 9, outcome: "timeout" },
      { minutesAgo: 8, outcome: "provider_error", httpStatus: 529 },
      { minutesAgo: 7, outcome: "over_budget" },
      { minutesAgo: 6, outcome: "over_budget" },
      { minutesAgo: 1 },
    );
    expect((await status()).headline).toMatchObject({ code: "ok", failures: { failed: 2, of: 3 } });
    await seed({ minutesAgo: 5, purpose: "model_check", outcome: "empty" });
    expect((await status()).headline).toMatchObject({ code: "unreliable", failures: { failed: 3, of: 4 } });
    // Only the last 10 count: ten that worked push the failures out.
    await seed(...Array.from({ length: 10 }, (_, i) => ({ minutesAgo: 0.5 - i * 0.01 })));
    expect((await status()).headline).toMatchObject({ code: "ok", failures: { failed: 0, of: 10 } });
  });

  it.each([
    ["timeout", {}],
    ["refusal", {}],
    ["max_tokens", {}],
    ["empty", {}],
    ["provider_error", { httpStatus: 529 }],
  ] as const)("says what went wrong when the newest call ended in %s", async (outcome, extra) => {
    await seed({ minutesAgo: 1, purpose: "extraction", outcome, ...extra });
    const { headline, responders } = await status();
    expect(headline).toMatchObject({ code: outcome, failures: { failed: 1, of: 1 } });
    expect(responders).toBe("unknown");
  });

  it("marks a model that needs the provider's data retention, for the hint a 400 gets", async () => {
    await seed({ minutesAgo: 1, purpose: "extraction", model: NEEDS_RETENTION.id, outcome: "provider_error", httpStatus: 400 });
    expect((await status()).headline).toMatchObject({ code: "provider_error", needsDataRetention: true, call: { httpStatus: 400, model: NEEDS_RETENTION.id } });
  });

  it("lets a check speak for the app only when it checked a model the app uses: another model's never hides a broken setup or blames a working one", async () => {
    expect(s.ctx.config.llm).toMatchObject({ interviewModel: DEFAULT.id, extractionModel: DEFAULT.id });
    expect(NEEDS_RETENTION.id).not.toBe(DEFAULT.id);
    // Chats and extraction work; then the founder checks the data-retention model, which the app doesn't use, and it answers 400.
    await seed({ minutesAgo: 9 }, { minutesAgo: 8, purpose: "extraction" }, { minutesAgo: 1, purpose: "model_check", model: NEEDS_RETENTION.id, outcome: "provider_error", httpStatus: 400 });
    let read = await status();
    expect(read.headline).toMatchObject({ code: "ok", needsDataRetention: false, failures: { failed: 0, of: 2 }, call: { purpose: "extraction", model: DEFAULT.id } });
    expect(read.purposes.find((line) => line.purpose === "model_check")?.last).toMatchObject({ model: NEEDS_RETENTION.id, outcome: "provider_error" });

    // The app's model becomes unknown to the provider; a check of another model that answers changes nothing.
    await s.reset(NOW);
    staff = await makeStaff(s.ctx);
    await seed(
      { minutesAgo: 3, outcome: "config_error", configProblem: "model_not_found", httpStatus: 404 },
      ...Array.from({ length: 4 }, (_, i) => ({ minutesAgo: 2 - i * 0.1, purpose: "model_check" as const, model: HAIKU_LIKE.id })),
    );
    read = await status();
    expect(read.headline).toMatchObject({ code: "config_error", call: { purpose: "interview_turn", configProblem: "model_not_found" }, failures: { failed: 1, of: 1 } });
    expect(read.responders).toBe("script");

    // A check of the app's own model does speak.
    await seed({ minutesAgo: 0.5, purpose: "model_check", model: DEFAULT.id });
    expect((await status()).headline).toMatchObject({ code: "ok", call: { purpose: "model_check", model: DEFAULT.id }, failures: { failed: 1, of: 2 } });
  });

  it("says responders get the script's questions when the newest chat call failed", async () => {
    await seed({ minutesAgo: 9 }, { minutesAgo: 2, outcome: "refusal" }, { minutesAgo: 1, purpose: "extraction" });
    expect((await status()).responders).toBe("script");
  });

  it("reads the hour as the ceiling counts it: this test-time hour's row, its limits and when it turns over", async () => {
    offsetClockOf(s.ctx).adopt(3 * DAY_MS);
    // Last real hour's count is another hour on the test clock.
    await s.ctx.db.insert(llmCallCounters).values({ hour: new Date("2026-11-20T10:00:00.000Z"), calls: 9 });
    await countThisHour(4);
    expect((await status()).hour).toEqual({
      calls: 4,
      max: MAX_CALLS,
      interviewLimit: callLimitFor("interview_turn", MAX_CALLS),
      testToolsLimit: Math.floor((MAX_CALLS * TEST_TOOLS.callSharePercent) / 100),
      resetsAt: "2026-11-23T11:00:00.000Z",
    });
  });

  it("gives each purpose its last call, the last hour's calls and how many worked, and the last day's calls and cost", async () => {
    await seed(
      { minutesAgo: 2 * 24 * 60, purpose: "extraction" },
      { minutesAgo: 120, purpose: "extraction", outcome: "timeout" },
      { minutesAgo: 30, purpose: "extraction", tokens: { input: 1000, output: 500 } },
      { minutesAgo: 10, purpose: "extraction", outcome: "provider_error", httpStatus: 500 },
    );
    const lines = (await status()).purposes;
    expect(lines.map((line) => line.purpose)).toEqual([...LLM_PURPOSES]);
    const extraction = lines.find((line) => line.purpose === "extraction")!;
    expect(extraction.last).toMatchObject({ outcome: "provider_error", httpStatus: 500 });
    expect(extraction.lastHour).toEqual({ calls: 2, ok: 1, notSent: 0 });
    const price = DEFAULT.price;
    expect(extraction.last24h.calls).toBe(3);
    expect(extraction.last24h.cost.usd).toBeCloseTo((1000 * price.inputPerMTok + 500 * price.outputPerMTok) / 1e6, 10);
    // The two calls without token counts make the day's cost approximate.
    expect(extraction.last24h.cost.approximate).toBe(true);
    expect(lines.find((line) => line.purpose === "model_check")).toEqual({
      purpose: "model_check",
      last: null,
      lastHour: { calls: 0, ok: 0, notSent: 0 },
      last24h: { calls: 0, cost: { usd: 0, approximate: false } },
    });
  });

  it("counts the calls the hourly ceiling refused apart from those it sent", async () => {
    await seed(
      { minutesAgo: 20, purpose: "extraction_experiment" },
      ...Array.from({ length: 4 }, (_, i) => ({ minutesAgo: 10 - i, purpose: "extraction_experiment" as const, outcome: "over_budget" as const, latencyMs: 0 })),
    );
    const line = (await status()).purposes.find((entry) => entry.purpose === "extraction_experiment")!;
    expect(line.lastHour).toEqual({ calls: 1, ok: 1, notSent: 4 });
    expect(line.last24h.calls).toBe(5);
  });

  it("lists the 20 newest calls of every purpose, newest first, and the configured models first for a check", async () => {
    await seed(...Array.from({ length: 25 }, (_, i) => ({ minutesAgo: 25 - i, purpose: LLM_PURPOSES[i % LLM_PURPOSES.length]! })));
    const read = await status();
    expect(read.recent).toHaveLength(20);
    expect(read.recent.map((call) => call.at)).toEqual([...read.recent.map((call) => call.at)].sort().reverse());
    expect(read.configured).toEqual({
      interview: { model: s.ctx.config.llm.interviewModel, label: DEFAULT.label, effort: "low" },
      extraction: { model: s.ctx.config.llm.extractionModel, label: DEFAULT.label, effort: "medium" },
    });
    expect(read.checkModels[0]).toMatchObject({ id: DEFAULT.id, usedFor: { interview: true, extraction: true } });
    expect(read.checkModels.map((option) => option.id).sort()).toEqual(TEST_MODEL_CATALOG.map((spec) => spec.id).sort());
  });

  it("puts a configured model the catalog doesn't list first too", async () => {
    const t = await createStagingTestContext({ now: NOW, env: { LLM_INTERVIEW_MODEL: "some-configured-model" } });
    try {
      const other = await makeStaff(t.ctx);
      const read = await getModelStatus(t.ctx, other);
      expect(read.checkModels.slice(0, 2).map((option) => option.id)).toEqual([DEFAULT.id, "some-configured-model"]);
      expect(read.configured.interview).toEqual({ model: "some-configured-model", label: "some-configured-model", effort: "low" });
    } finally {
      await t.close();
    }
  });

  it("reads no chat, so it writes no access-log row", async () => {
    await seed({ minutesAgo: 1 });
    await status();
    expect(await s.ctx.db.select().from(staffAccessLog)).toEqual([]);
  });

  it("refuses a disabled staff account", async () => {
    await expect(getModelStatus(s.ctx, { ...staff, disabledAt: s.ctx.clock.now() })).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("checking the model now", () => {
  let s: StagingTestContext;
  let staff: Awaited<ReturnType<typeof makeStaff>>;
  beforeAll(async () => {
    s = await createStagingTestContext({ now: NOW, env: { LLM_MAX_CALLS_PER_HOUR: String(MAX_CALLS) } });
  });
  beforeEach(async () => {
    await s.reset(NOW);
    staff = await makeStaff(s.ctx);
  });
  afterAll(async () => {
    await s.close();
  });

  it("makes exactly one counted model_check call with the fixed words, and answers with its logged row and the status", async () => {
    s.llm.setHandler("model_check", () => ({ ok: true, text: '{"ok":true}', model: HAIKU_LIKE.id, latencyMs: 900, usage: { inputTokens: 30, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 } }));
    const answer = await checkModelNow(s.ctx, staff, { model: HAIKU_LIKE.id });

    expect(s.llm.calls).toEqual([
      {
        purpose: "model_check",
        model: HAIKU_LIKE.id,
        system: MODEL_CHECK_SYSTEM,
        messages: [{ role: "user", content: MODEL_CHECK_USER }],
        jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
        maxTokens: MODEL_CHECK_MAX_TOKENS,
        effort: "low",
        timeoutMs: TEST_TOOLS.modelCheckTimeoutMs,
        // This model has no server-side fallback, so the request leaves it out.
        serverSideFallback: false,
      },
    ]);
    expect(MODEL_CHECK_SYSTEM).toBe('This is a connection check from the app\'s test environment. Reply with the JSON object {"ok": true} and nothing else.');
    expect(MODEL_CHECK_USER).toBe("Check.");
    // Counted in the hour, like any call.
    expect(await s.ctx.db.select().from(llmCallCounters)).toEqual([{ hour: callHourOf(s.ctx.clock.now()), calls: 1 }]);

    const logged = await s.ctx.db.select().from(testLlmCalls);
    expect(logged).toHaveLength(1);
    expect(answer.call).toMatchObject({ id: logged[0]!.id, purpose: "model_check", model: HAIKU_LIKE.id, modelLabel: HAIKU_LIKE.label, outcome: "ok", latencyMs: 900 });
    // The app doesn't use this model, so its check says nothing about whether the app's AI is answering.
    expect(answer.status.headline).toMatchObject({ code: "none", call: null });
    expect(answer.status.purposes.find((line) => line.purpose === "model_check")?.last).toMatchObject({ id: logged[0]!.id });
    expect(answer.status.hour.calls).toBe(1);
    expect(s.logger.entries.filter((entry) => entry.event === "model_check_done")).toEqual([{ level: "info", event: "model_check_done", fields: { outcome: "ok" } }]);
  });

  it("takes the fallback for a model that has one, and says how a failed check went", async () => {
    s.llm.setHandler("model_check", () => ({ ok: false, reason: "config_error", configProblem: "authentication", httpStatus: 401, latencyMs: 120, detail: "AuthenticationError:401" }));
    const answer = await checkModelNow(s.ctx, staff, { model: DEFAULT.id });
    expect(s.llm.calls[0]).toMatchObject({ serverSideFallback: true });
    expect(answer.call).toMatchObject({ outcome: "config_error", configProblem: "authentication", httpStatus: 401, errorClass: "AuthenticationError:401" });
    expect(answer.status.headline.code).toBe("config_error");
  });

  it("checks a configured model the catalog doesn't list, and nothing else", async () => {
    const t = await createStagingTestContext({ now: NOW, env: { LLM_EXTRACTION_MODEL: "some-configured-model" } });
    try {
      const other = await makeStaff(t.ctx);
      t.llm.setHandler("model_check", () => '{"ok":true}');
      await expect(checkModelNow(t.ctx, other, { model: "some-configured-model" })).resolves.toMatchObject({ call: { model: "some-configured-model" } });
      await expect(checkModelNow(t.ctx, other, { model: "not-a-listed-model" })).rejects.toMatchObject({ code: "bad_request", message: "Pick one of the listed models." });
      expect(t.llm.calls).toHaveLength(1);
    } finally {
      await t.close();
    }
  });

  it("sends nothing once the test tools' share of the hour is used up, and says so", async () => {
    s.llm.setHandler("model_check", () => '{"ok":true}');
    await s.ctx.db.insert(llmCallCounters).values({ hour: callHourOf(s.ctx.clock.now()), calls: callLimitFor("model_check", MAX_CALLS, { testToolsAllowed: true }) });
    const answer = await checkModelNow(s.ctx, staff, { model: DEFAULT.id });
    expect(s.llm.calls).toEqual([]);
    expect(answer.call.outcome).toBe("over_budget");
    // Chats still have room this hour, so the headline isn't about the hour's limit: nothing has reached the model.
    expect(answer.status.headline.code).toBe("none");
  });

  it("still says how the check went when the call log couldn't keep it", async () => {
    s.llm.setHandler("model_check", () => ({ ok: true, text: '{"ok":true}', model: DEFAULT.id, latencyMs: 640 }));
    // The bare fake: no call log around it, as when the log's insert fails.
    const answer = await checkModelNow({ ...s.ctx, llm: s.llm }, staff, { model: DEFAULT.id });
    expect(await s.ctx.db.select().from(testLlmCalls)).toEqual([]);
    expect(answer.call).toMatchObject({ purpose: "model_check", model: DEFAULT.id, outcome: "ok", latencyMs: 640, effort: "low" });
  });

  it("refuses a disabled staff account before calling anything", async () => {
    await expect(checkModelNow(s.ctx, { ...staff, disabledAt: s.ctx.clock.now() }, { model: DEFAULT.id })).rejects.toMatchObject({ code: "forbidden" });
    expect(s.llm.calls).toEqual([]);
  });
});

describe("the model status anywhere else", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext({ now: NOW });
  });
  afterAll(async () => {
    await t.close();
  });

  it("is not found, and the check calls nothing", async () => {
    const staff = await makeStaff(t.ctx);
    await expect(getModelStatus(t.ctx, staff)).rejects.toMatchObject({ code: "not_found" });
    await expect(checkModelNow(t.ctx, staff, { model: DEFAULT.id })).rejects.toMatchObject({ code: "not_found" });
    expect(t.llm.calls).toEqual([]);
    expect(await t.ctx.db.select().from(llmCallCounters)).toEqual([]);
  });
});
