import { and, desc, eq, gt, gte, inArray, ne, or, type SQL } from "drizzle-orm";
import { TestModelCheckBody, type TestCallView, type TestModelCheckResponse, type TestModelOption, type TestModelStatus } from "@/lib/contracts";
import { LLM_PURPOSES, TEST_TOOLS, type LlmEffort, type LlmPurpose, type TestStatusHeadline } from "@/lib/domain";
import { addDays, addMs, DAY_MS, HOUR_MS, realNow } from "../../clock";
import { modelSpec, type AppConfig } from "../../config";
import type { AppContext } from "../../context";
import { llmCallCounters, testLlmCalls } from "../../db/schema";
import { callHourOf, callLimitFor, nextCallHour } from "../../llm/ceiling";
import { recordedCallOf, type LlmJsonRequest, type LlmJsonResult } from "../../llm/types";
import { parseBody, type StaffActor } from "../../moderation/access-log";
import { callLogRow, usageFromColumns } from "./codecs";
import { assertTestToolsCaller } from "./guard";
import { checkableModel, modelLabel, serverSideFallbackFor, testModelOptions } from "./models";
import { costOfUsage, sumCosts } from "./pricing";
import { callView } from "./views";

/**
 * "Is the AI answering?" on the test panel (final design 5.8, decision 6), read from the content-free
 * model-call log (test_llm_calls, real time, kept TEST_TOOLS.callLogDays) and the hourly ceiling's own
 * count (llm_call_counters, test time, the key the ceiling itself uses). Codes, counts and times only:
 * nothing here reads a chat, so it writes no access-log row.
 *
 * "Check the model now" makes one counted call of its own (purpose model_check) with fixed text that
 * holds no data; the call log records it like any other call.
 */

type CallRow = typeof testLlmCalls.$inferSelect;

const RECENT_CALLS_SHOWN = 20;

export const MODEL_CHECK_SYSTEM = 'This is a connection check from the app\'s test environment. Reply with the JSON object {"ok": true} and nothing else.';
export const MODEL_CHECK_USER = "Check.";
/** Room for the reply, and for the thinking that some models always do first. */
export const MODEL_CHECK_MAX_TOKENS = 1024;
const MODEL_CHECK_SCHEMA = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false };

export async function getModelStatus(ctx: AppContext, staff: StaffActor): Promise<TestModelStatus> {
  assertTestToolsCaller(ctx, staff);
  const now = realNow(ctx.clock);
  const since = addDays(now, -TEST_TOOLS.callLogDays);
  const hour = await thisHour(ctx);
  const forTheApp = speaksForTheApp(ctx.config.llm);
  const [newest] = await callsSince(ctx, since, { where: forTheApp, limit: 1 });
  // Calls the ceiling refused never reached the provider, so they say nothing about how reliable it is.
  const reached = await callsSince(ctx, since, { where: forTheApp, reachedOnly: true, limit: TEST_TOOLS.statusRecentCalls });
  const [lastChat] = await callsSince(ctx, since, { purposes: ["interview_turn"], limit: 1 });
  const [lastChatSent] = await callsSince(ctx, since, { purposes: ["interview_turn"], reachedOnly: true, limit: 1 });
  return {
    headline: headlineOf(newest ?? null, reached, hour),
    responders: respondersOf(lastChat ?? null, lastChatSent ?? null, hour),
    configured: {
      interview: configuredModel(ctx.config.llm.interviewModel, ctx.config.llm.interviewEffort),
      extraction: configuredModel(ctx.config.llm.extractionModel, ctx.config.llm.extractionEffort),
    },
    hour,
    purposes: await purposeLines(ctx, { now, since }),
    recent: (await callsSince(ctx, since, { limit: RECENT_CALLS_SHOWN })).map(callView),
    checkModels: configuredFirst(testModelOptions(ctx.config)),
  };
}

/**
 * Makes one tiny call to `model` (one the app is configured with, or a catalog model): fixed words,
 * no chat, counted in the hourly ceiling under the test tools' share. Answers with the logged call
 * and the status as it now stands.
 */
export async function checkModelNow(ctx: AppContext, staff: StaffActor, body: TestModelCheckBody): Promise<TestModelCheckResponse> {
  assertTestToolsCaller(ctx, staff);
  const model = checkableModel(ctx.config, parseBody(TestModelCheckBody, body).model);
  const request: LlmJsonRequest = {
    purpose: "model_check",
    model,
    system: MODEL_CHECK_SYSTEM,
    messages: [{ role: "user", content: MODEL_CHECK_USER }],
    jsonSchema: MODEL_CHECK_SCHEMA,
    maxTokens: MODEL_CHECK_MAX_TOKENS,
    effort: "low",
    timeoutMs: TEST_TOOLS.modelCheckTimeoutMs,
    serverSideFallback: serverSideFallbackFor(model),
  };
  const startedAt = realNow(ctx.clock);
  const result = await ctx.llm.completeJson(request);
  // The call log wrote its row as the call returned; should that write have failed, the result itself still says how it went.
  const call = (await loggedCheck(ctx, model, startedAt)) ?? unloggedCallView(request, result, realNow(ctx.clock));
  ctx.logger.info("model_check_done", { outcome: call.outcome });
  return { call, status: await getModelStatus(ctx, staff) };
}

// ---------------------------------------------------------------------------
// The headline
// ---------------------------------------------------------------------------

/**
 * The calls the headline is about: the app's own chats and extraction, and the founder's checks of a
 * model the app is configured with. Re-runs and test-case runs may try any catalog model, and so may
 * a check: those say how that model is doing (in the check's own result and the purpose lines),
 * never whether the app's AI is answering, so they can't hide a broken setup or blame a working one.
 */
function speaksForTheApp(llm: Pick<AppConfig["llm"], "interviewModel" | "extractionModel">): SQL {
  const configured = [...new Set([llm.interviewModel, llm.extractionModel])];
  return or(
    inArray(testLlmCalls.purpose, ["interview_turn", "extraction"] satisfies LlmPurpose[]),
    and(eq(testLlmCalls.purpose, "model_check"), inArray(testLlmCalls.model, configured)),
  )!;
}

/**
 * From the newest call of the app's own chats, extraction or checks of its models (none, a refused
 * setup, the hour's calls used up, unreliable, fine, or how it failed). A call the ceiling refused speaks only
 * while chats are refused too, which is what the headline then says: a check refused because the test
 * tools' share is used up, or a refusal from an hour that has since turned over, leaves the newest
 * call that reached the provider to decide.
 */
function headlineOf(newest: CallRow | null, reached: readonly CallRow[], hour: TestModelStatus["hour"]): TestModelStatus["headline"] {
  const chatsRefusedNow = hour.calls >= hour.interviewLimit;
  const latest = newest?.outcome === "over_budget" && !chatsRefusedNow ? (reached[0] ?? null) : newest;
  if (!latest) return { code: "none", call: null, failures: null, needsDataRetention: false };
  const failed = reached.filter((call) => call.outcome !== "ok").length;
  const failures = reached.length > 0 ? { failed, of: reached.length } : null;
  return {
    code: headlineCode(latest, failed),
    call: callView(latest),
    failures,
    needsDataRetention: modelSpec(latest.model)?.needsDataRetention === true,
  };
}

/**
 * Whose questions chats are getting: the AI's if the newest chat call worked, the script's if it
 * didn't. A chat call the ceiling refused says so only while chats are still refused this hour.
 */
function respondersOf(lastChat: CallRow | null, lastChatSent: CallRow | null, hour: TestModelStatus["hour"]): TestModelStatus["responders"] {
  const latest = lastChat?.outcome === "over_budget" && hour.calls < hour.interviewLimit ? lastChatSent : lastChat;
  if (!latest) return "unknown";
  return latest.outcome === "ok" ? "ai" : "script";
}

function headlineCode(latest: CallRow, failedOfRecent: number): TestStatusHeadline {
  if (latest.outcome === "config_error") return "config_error";
  if (latest.outcome === "over_budget") return "over_budget";
  if (failedOfRecent >= TEST_TOOLS.statusUnreliableFailures) return "unreliable";
  if (latest.outcome === "ok") return "ok";
  return latest.outcome as TestStatusHeadline;
}

// ---------------------------------------------------------------------------
// The hour, the purposes and the log
// ---------------------------------------------------------------------------

/** This clock hour of the ceiling (test time, as the ceiling counts it) and the limits it applies. */
async function thisHour(ctx: Pick<AppContext, "db" | "clock" | "config">): Promise<TestModelStatus["hour"]> {
  const now = ctx.clock.now();
  const max = ctx.config.llm.maxCallsPerHour;
  const [row] = await ctx.db.select({ calls: llmCallCounters.calls }).from(llmCallCounters).where(eq(llmCallCounters.hour, callHourOf(now)));
  return {
    calls: row?.calls ?? 0,
    max,
    interviewLimit: callLimitFor("interview_turn", max),
    // The share every test-tool purpose has, in the test environment.
    testToolsLimit: callLimitFor("model_check", max, { testToolsAllowed: true }),
    resetsAt: nextCallHour(now).toISOString(),
  };
}

/** For each purpose: its last call, how many in the last hour and how many worked, and the last day's calls and cost. Real time. */
async function purposeLines(ctx: Pick<AppContext, "db">, window: { now: Date; since: Date }): Promise<TestModelStatus["purposes"]> {
  const lastPerPurpose = await ctx.db
    .selectDistinctOn([testLlmCalls.purpose])
    .from(testLlmCalls)
    .where(gt(testLlmCalls.calledAt, window.since))
    .orderBy(testLlmCalls.purpose, desc(testLlmCalls.calledAt), desc(testLlmCalls.id));
  const dayAgo = addMs(window.now, -DAY_MS);
  const hourAgo = addMs(window.now, -HOUR_MS);
  const lastDay = await ctx.db
    .select({
      purpose: testLlmCalls.purpose,
      model: testLlmCalls.model,
      calledAt: testLlmCalls.calledAt,
      outcome: testLlmCalls.outcome,
      fallbackUsed: testLlmCalls.fallbackUsed,
      inputTokens: testLlmCalls.inputTokens,
      outputTokens: testLlmCalls.outputTokens,
      cacheReadTokens: testLlmCalls.cacheReadTokens,
      cacheWriteTokens: testLlmCalls.cacheWriteTokens,
    })
    .from(testLlmCalls)
    .where(gt(testLlmCalls.calledAt, dayAgo));
  return LLM_PURPOSES.map((purpose) => {
    const day = lastDay.filter((call) => call.purpose === purpose);
    const hour = day.filter((call) => call.calledAt.getTime() > hourAgo.getTime());
    const last = lastPerPurpose.find((call) => call.purpose === purpose);
    return {
      purpose,
      last: last ? callView(last) : null,
      lastHour: {
        calls: hour.filter((call) => call.outcome !== "over_budget").length,
        ok: hour.filter((call) => call.outcome === "ok").length,
        notSent: hour.filter((call) => call.outcome === "over_budget").length,
      },
      last24h: {
        calls: day.length,
        cost: sumCosts(day.map((call) => costOfUsage(call.model, usageFromColumns(call), { fallbackUsed: call.fallbackUsed }))),
      },
    };
  });
}

/** Logged calls since `since`, newest first: of some purposes, or matching `where`, and only those that reached the provider, when asked. */
function callsSince(
  ctx: Pick<AppContext, "db">,
  since: Date,
  options: { purposes?: readonly LlmPurpose[]; where?: SQL; reachedOnly?: boolean; limit: number },
): Promise<CallRow[]> {
  return ctx.db
    .select()
    .from(testLlmCalls)
    .where(
      and(
        gt(testLlmCalls.calledAt, since),
        options.purposes ? inArray(testLlmCalls.purpose, [...options.purposes]) : undefined,
        options.where,
        options.reachedOnly ? ne(testLlmCalls.outcome, "over_budget") : undefined,
      ),
    )
    .orderBy(desc(testLlmCalls.calledAt), desc(testLlmCalls.id))
    .limit(options.limit);
}

function configuredModel(model: string, effort: LlmEffort): TestModelStatus["configured"]["interview"] {
  return { model, label: modelLabel(model), effort };
}

/** The models the app is configured with first, then the rest of the catalog, each in its own order. */
function configuredFirst(options: readonly TestModelOption[]): TestModelOption[] {
  const configured = (option: TestModelOption) => option.usedFor.interview || option.usedFor.extraction;
  return [...options.filter(configured), ...options.filter((option) => !configured(option))];
}

// ---------------------------------------------------------------------------
// The check's own call
// ---------------------------------------------------------------------------

/** The call log's row for the check just made: the newest check of this model since it started. */
async function loggedCheck(ctx: Pick<AppContext, "db">, model: string, startedAt: Date): Promise<TestCallView | null> {
  const [row] = await ctx.db
    .select()
    .from(testLlmCalls)
    .where(and(eq(testLlmCalls.purpose, "model_check"), eq(testLlmCalls.model, model), gte(testLlmCalls.calledAt, startedAt)))
    .orderBy(desc(testLlmCalls.calledAt), desc(testLlmCalls.id))
    .limit(1);
  return row ? callView(row) : null;
}

/** The check as the call log would have kept it, built from its result (no text). */
function unloggedCallView(request: LlmJsonRequest, result: LlmJsonResult, at: Date): TestCallView {
  const row = callLogRow({ purpose: request.purpose, model: request.model, effort: request.effort }, { ...recordedCallOf(result), text: null }, at);
  return callView({
    id: row.id,
    calledAt: row.calledAt,
    purpose: row.purpose,
    model: row.model,
    servedModel: row.servedModel ?? null,
    effort: row.effort,
    outcome: row.outcome,
    configProblem: row.configProblem ?? null,
    errorClass: row.errorClass ?? null,
    httpStatus: row.httpStatus ?? null,
    fallbackUsed: row.fallbackUsed ?? false,
    latencyMs: row.latencyMs,
    inputTokens: row.inputTokens ?? null,
    outputTokens: row.outputTokens ?? null,
    cacheReadTokens: row.cacheReadTokens ?? null,
    cacheWriteTokens: row.cacheWriteTokens ?? null,
  });
}
