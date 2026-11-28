import type { ReactNode } from "react";
import Link from "next/link";
import { Notice } from "@/components/ui";
import { getAppContext } from "@/server/context";
import { requirePageRequester } from "../_lib/session";
import { AppNav } from "./_components/AppNav";
import { SessionKeepAlive } from "./_components/SessionKeepAlive";
import { SignOutButton } from "./_components/SignOutButton";

/**
 * The signed-in requester's shell: app name, main navigation and sign-out, around every page in
 * (app). Pages render their own <main> (PageShell) and still call requirePageRequester()
 * themselves: this check doesn't re-run when the requester moves between pages.
 */
export default async function AppLayout({ children }: { children: ReactNode }) {
  const user = await requirePageRequester();
  const { config } = await getAppContext();

  return (
    <>
      <a
        href="#content"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-2 focus:z-10 focus:rounded-lg focus:bg-surface focus:px-4 focus:py-3 focus:text-sm focus:font-medium"
      >
        Skip to content
      </a>
      <header className="border-b border-line bg-surface">
        <div className="mx-auto w-full max-w-3xl px-4 pt-2">
          <div className="flex items-center justify-between gap-4">
            <Link href="/dashboard" className="inline-flex min-h-11 items-center font-semibold tracking-tight">
              {config.appName}
            </Link>
            <SignOutButton />
          </div>
          <AppNav />
        </div>
      </header>
      {user.status === "suspended" ? (
        <div className="mx-auto w-full max-w-3xl px-4 pt-4">
          <Notice tone="warning" title="Your account is suspended">
            This follows a review of reports about your account. You can still see your dates, reports and settings, but you
            can&apos;t send new feedback links.
          </Notice>
        </div>
      ) : null}
      <div id="content" tabIndex={-1} className="flex flex-1 flex-col outline-none">
        {children}
      </div>
      <SessionKeepAlive />
    </>
  );
}
