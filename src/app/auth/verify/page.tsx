import type { Metadata } from "next";
import Link from "next/link";
import { getAppContext } from "@/server/context";
import { VerifySignIn } from "./_components/VerifySignIn";

export const metadata: Metadata = { title: "Finish signing in" };

/**
 * Where the sign-in email's link lands (/auth/verify#t=<token>). The token is in the fragment, which
 * the browser never sends to the server, and it is exchanged only when the person taps the button:
 * an email scanner that opens the link can't use it up.
 */
export default async function VerifyPage() {
  const { config } = await getAppContext();
  return (
    <main className="mx-auto w-full max-w-md flex-1 px-4 pb-16 pt-10">
      <Link href="/" className="inline-flex min-h-11 items-center text-sm font-semibold tracking-tight">
        {config.appName}
      </Link>
      <div className="mt-4">
        <VerifySignIn appName={config.appName} />
      </div>
    </main>
  );
}
