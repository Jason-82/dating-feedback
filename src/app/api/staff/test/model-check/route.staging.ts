import { TestModelCheckBody, type TestModelCheckResponse } from "@/lib/contracts";
import { requireStaff } from "@/server/auth";
import { json, readJson, route } from "@/server/http";
import { checkModelNow } from "@/server/staging/ai/model-status";

/** Seconds the host gives the check: its one model call times out well inside this. */
export const maxDuration = 60;

/**
 * Test environment, staff: "Check the model now". One tiny call to the model asked for, with fixed
 * words and no chat, counted in the hourly ceiling; answers with how it went and the model status
 * as it now stands. 404 anywhere else.
 */
export const POST = route(
  "POST /api/staff/test/model-check",
  async (request, ctx) => {
    const staff = await requireStaff(ctx, request);
    const body = await readJson(request, TestModelCheckBody);
    return json((await checkModelNow(ctx, staff, body)) satisfies TestModelCheckResponse);
  },
  { stagingOnly: true },
);
