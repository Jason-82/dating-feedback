import type { Metadata } from "next";
import Link from "next/link";
import { Button, Notice } from "@/components/ui";
import { requesterReturnPath } from "@/lib/return-path";
import { ACCOUNT_CLOSED_MESSAGE, MAGIC_LINK_TTL_MINUTES, oauthAvailability } from "@/server/auth";
import { isStaging } from "@/server/config";
import { getAppContext } from "@/server/context";
import { redirectIfSignedIn } from "../_lib/session";
import { EmailSignInForm } from "./_components/EmailSignInForm";

export const metadata: Metadata = { title: "Sign in" };

/**
 * Fixed copy for /login?error=<code>, set by the Google and Apple callbacks: "cancelled", or the
 * AppError code of the failure. Only these strings are ever shown, never text from the URL. A Map,
 * so a code like "constructor" can't reach Object.prototype.
 */
const SIGN_IN_ERRORS = new Map<string, string>([
  ["cancelled", "Sign-in was cancelled. You can try again, or use an email link instead."],
  ["unauthorized", "Sign-in didn't complete. Please try again, or use an email link instead."],
  ["forbidden", ACCOUNT_CLOSED_MESSAGE],
  ["unavailable", "That sign-in option isn't working right now. Please try again in a moment, or use an email link instead."],
]);
const GENERIC_SIGN_IN_ERROR = "Something went wrong signing you in. Please try again.";

/**
 * `?next=` names the requester page to land on after signing in (decision 9): set by the redirect of
 * a signed-out visit to that page, and checked here against the allowed shapes, so a crafted link
 * can't send anyone elsewhere. Every sign-in method carries it on.
 */
export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { error, next: requested } = await searchParams;
  const next = requesterReturnPath(requested);
  await redirectIfSignedIn(next);
  const ctx = await getAppContext();
  const providers = oauthAvailability(ctx);
  const errorMessage = typeof error === "string" ? (SIGN_IN_ERRORS.get(error) ?? GENERIC_SIGN_IN_ERROR) : null;

  return (
    <main className="mx-auto w-full max-w-md flex-1 px-4 pb-16 pt-10">
      <Link href="/" className="inline-flex min-h-11 items-center text-sm font-semibold tracking-tight">
        {ctx.config.appName}
      </Link>
      <h1 className="mt-4 text-2xl font-semibold tracking-tight">Sign in</h1>
      <p className="mt-1 text-muted">New here? The same email link creates your account.</p>

      {errorMessage ? (
        <Notice tone="error" className="mt-6">
          {errorMessage}
        </Notice>
      ) : null}

      <div className="mt-6">
        <EmailSignInForm minutesValid={MAGIC_LINK_TTL_MINUTES} testPasscode={isStaging(ctx.config)} next={next ?? undefined} />
      </div>

      {providers.google || providers.apple ? (
        <div className="mt-8">
          <p className="flex items-center gap-3 text-sm text-muted">
            <span aria-hidden className="h-px flex-1 bg-line" />
            or
            <span aria-hidden className="h-px flex-1 bg-line" />
          </p>
          <div className="mt-4 flex flex-col gap-3">
            {providers.apple ? <ProviderButton provider="apple" label="Continue with Apple" next={next} /> : null}
            {providers.google ? <ProviderButton provider="google" label="Continue with Google" next={next} /> : null}
          </div>
          <p className="mt-3 text-sm text-muted">We only ask Apple or Google for your email address.</p>
        </div>
      ) : null}

      <p className="mt-10 text-sm text-muted">For adults only: new accounts confirm they&apos;re 18 or older during setup.</p>
    </main>
  );
}

/**
 * A GET form rather than a link: it always does a full navigation to the start route, which a
 * prefetching or client-side <Link> wouldn't (and a prefetch would start a sign-in flow). Its only
 * field is the page to come back to, already checked, which the start route checks again.
 */
function ProviderButton({ provider, label, next }: { provider: "google" | "apple"; label: string; next: string | null }) {
  return (
    <form method="get" action={`/api/auth/oauth/${provider}`}>
      {next ? <input type="hidden" name="next" value={next} /> : null}
      <Button type="submit" variant="secondary" size="lg" full>
        {label}
      </Button>
    </form>
  );
}
