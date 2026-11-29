import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { AppContext } from "@/server/context";
import { randomToken } from "@/server/crypto/tokens";
import { groupingSignals, responses } from "@/server/db/schema";
import { submitQuick } from "@/server/responder/quick";
import { createStagingTestContext, createTestContext, type StagingTestContext, type TestContext } from "../helpers/context";
import { consent, makeLink, QUICK, type TestLink } from "../responder/support";

/**
 * The self-answering check in the test environment: one person answers as every pretend person, from
 * one network, and the private windows of Chrome, Edge and Firefox share one cookie jar while any of
 * them is open. So the check is off there (SELF_ANSWER_CHECK=off): every answer counts as a
 * different person, and nothing is remembered.
 */

const ONE_NETWORK = "203.0.113.50";
const browser = () => randomToken(16);

/** A fresh device answers the link (quick option) with these signals. */
async function answer(ctx: AppContext, link: TestLink, signals: { rbCookie: string; ip: string }): Promise<void> {
  const resumeToken = await consent(ctx, link.token);
  await submitQuick(ctx, link.token, { resumeToken, ...signals }, QUICK);
}

/** Responders among the requester's pooled responses, counted as pooling counts them (group id, else response id). */
async function responderCount(ctx: AppContext, requesterId: string): Promise<number> {
  const rows = await ctx.db
    .select({ id: responses.id, groupId: responses.responderGroupId })
    .from(responses)
    .where(and(eq(responses.userId, requesterId), eq(responses.isShadow, false)));
  return new Set(rows.map((row) => row.groupId ?? row.id)).size;
}

async function answerThreeLinks(ctx: AppContext, browsers: string[]): Promise<string> {
  const first = await makeLink(ctx);
  const links = [first, await makeLink(ctx, { requesterId: first.requesterId }), await makeLink(ctx, { requesterId: first.requesterId })];
  for (const [index, link] of links.entries()) await answer(ctx, link, { rbCookie: browsers[index]!, ip: ONE_NETWORK });
  return first.requesterId;
}

describe("grouping in the test environment", () => {
  let t: StagingTestContext;
  beforeAll(async () => {
    t = await createStagingTestContext();
  });
  beforeEach(async () => {
    await t.reset();
  });
  afterAll(async () => {
    await t.close();
  });

  it("turns the check off", () => {
    expect(t.ctx.config.selfAnswerCheck).toBe("off");
  });

  it("counts each private window on one network as its own person", async () => {
    const requesterId = await answerThreeLinks(t.ctx, [browser(), browser(), browser()]);
    expect(await responderCount(t.ctx, requesterId)).toBe(3);
  });

  it("counts private windows sharing one cookie jar as different people too, and remembers nothing", async () => {
    const sharedJar = browser();
    const requesterId = await answerThreeLinks(t.ctx, [sharedJar, sharedJar, sharedJar]);
    expect(await responderCount(t.ctx, requesterId)).toBe(3);
    expect(await t.ctx.db.select().from(groupingSignals)).toEqual([]);
  });
});

describe("grouping in the test environment with SELF_ANSWER_CHECK=browser", () => {
  let t: StagingTestContext;
  beforeAll(async () => {
    t = await createStagingTestContext({ env: { SELF_ANSWER_CHECK: "browser" } });
  });
  afterAll(async () => {
    await t.close();
  });

  it("counts one browser's answers as one person, whatever the network", async () => {
    const same = browser();
    const requesterId = await answerThreeLinks(t.ctx, [same, same, browser()]);
    expect(await responderCount(t.ctx, requesterId)).toBe(2);
  });
});

describe("grouping anywhere else", () => {
  let other: TestContext;
  beforeAll(async () => {
    other = await createTestContext();
  });
  afterAll(async () => {
    await other.close();
  });

  it("counts the same network as one person, whatever the browser", async () => {
    expect(other.ctx.config.selfAnswerCheck).toBe("full");
    const requesterId = await answerThreeLinks(other.ctx, [browser(), browser(), browser()]);
    expect(await responderCount(other.ctx, requesterId)).toBe(1);
  });
});
