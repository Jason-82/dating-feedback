import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { inactiveScreenFor } from "@/app/r/_components/inactive";
import { LINK_NOT_ACTIVE_MESSAGE, submitQuick } from "@/server/responder";
import { jumpTestClock } from "@/server/staging";
import { createStagingTestContext, type StagingTestContext } from "../helpers/context";
import { consent, errorOf, makeLink, QUICK } from "../responder/support";

/**
 * A responder page left open while the founder moves the test clock forward: its next call is refused
 * because the link expired by the test clock, though by real time (the device's clock) it hasn't.
 * The refusal says so, and the page shows "expired" rather than guessing "closed" from its own clock.
 */

const NOW = "2026-11-20T10:00:00.000Z";
const PHONE = "198.51.100.20";

describe("a responder page open across a jump of the test clock", () => {
  let t: StagingTestContext;
  beforeAll(async () => {
    t = await createStagingTestContext({ now: NOW });
  });
  beforeEach(async () => {
    await t.reset(NOW);
  });
  afterAll(async () => {
    await t.close();
  });

  it("is told the link expired, by the test clock, while real time is still inside the link's week", async () => {
    const link = await makeLink(t.ctx);
    const device = { ip: PHONE, resumeToken: await consent(t.ctx, link.token, { ip: PHONE }) };
    await jumpTestClock(t.ctx, { jump: "seven_days" });

    const refusal = await errorOf(submitQuick(t.ctx, link.token, device, QUICK));
    expect(refusal).toEqual({ code: "gone", message: LINK_NOT_ACTIVE_MESSAGE, details: { state: "expired" } });

    const deviceNow = t.clock.now().getTime();
    expect(deviceNow).toBeLessThan(link.expiresAt.getTime());
    expect(inactiveScreenFor(refusal!.details!, link.expiresAt.toISOString(), deviceNow)).toBe("expired");
    // Without the server's word, the device's clock alone would have said closed.
    expect(inactiveScreenFor({}, link.expiresAt.toISOString(), deviceNow)).toBe("closed");
  });
});
