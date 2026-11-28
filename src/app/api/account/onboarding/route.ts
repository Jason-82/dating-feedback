import { OnboardingBody } from "@/lib/contracts";
import { completeOnboarding } from "@/server/account/profile";
import { requireRequester } from "@/server/auth";
import { json, readJson, route } from "@/server/http";

/**
 * POST /api/account/onboarding: 18+ confirmation, first name, pronoun and the browser's time zone.
 * Repeatable (a second call updates the name and pronoun). Returns MeResponse.
 */
export const POST = route("account.onboarding", async (request, ctx) => {
  const user = await requireRequester(ctx, request, { onboarded: false });
  const body = await readJson(request, OnboardingBody);
  return json({ user: await completeOnboarding(ctx, user.id, body) });
});
