import { TEST_ENVIRONMENT_BANNER } from "@/lib/copy";
import { isStagingEnv } from "@/server/config";

/**
 * The thin strip at the top of every page in the test environment (APP_ENV=staging), rendered by the
 * root layout so the requester app, sign-in, responder, console, error and not-found pages all carry
 * it. It depends only on the environment, never on who is looking, so a responder page still looks
 * the same on every device. It reads the environment alone (no database, nothing that can fail), so it
 * shows even when the rest of the app can't start.
 */
export function TestEnvironmentBanner() {
  if (!isStagingEnv()) return null;
  return (
    <p role="note" className="w-full bg-warning px-4 py-1.5 text-center text-sm font-semibold text-background">
      {TEST_ENVIRONMENT_BANNER}
    </p>
  );
}
