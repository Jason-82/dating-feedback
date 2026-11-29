"use client";

import { useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import type { z } from "zod";
import { Button, LinkButton, Notice } from "@/components/ui";
import { api, ApiError } from "@/lib/api-client";
import type { VerifyMagicLinkResponse } from "@/lib/contracts";
import { requesterLanding } from "@/lib/return-path";

type Failure =
  /** The link can't be used (expired, used, garbled): only a new one helps. */
  | { kind: "link"; message: string }
  /** The account can't sign in. */
  | { kind: "closed"; message: string }
  /** Worth another tap (offline, server busy). */
  | { kind: "retry"; message: string };

/**
 * Reads the sign-in token from the URL fragment (#t=...) and exchanges it for a session only when
 * the person taps "Sign in", then goes to onboarding when the server says so, else to the page the
 * link asked for (`?next=`), else the dashboard. The navigation replaces this history entry, so the
 * token doesn't stay in the browser's history.
 */
export function VerifySignIn({ appName }: { appName: string }) {
  const router = useRouter();
  // Null while rendering on the server and hydrating: the fragment exists only in the browser.
  const fragment = useSyncExternalStore<string | null>(subscribeToHashChanges, readFragment, () => null);
  const token = fragment === null ? undefined : tokenFrom(fragment);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);

  async function signIn() {
    if (!token) return;
    setPending(true);
    setFailure(null);
    try {
      const { next } = await api<z.infer<typeof VerifyMagicLinkResponse>>("/api/auth/verify", { body: { token } });
      // Stays pending until the next page replaces this one.
      router.replace(landingAfterVerify(next, window.location.search));
    } catch (error) {
      setFailure(failureFor(error));
      setPending(false);
    }
  }

  if (token === null || (failure && failure.kind !== "retry")) {
    const closed = failure?.kind === "closed";
    return (
      <div className="flex flex-col gap-4">
        <h1 ref={focusOnMount} tabIndex={-1} className="text-2xl font-semibold tracking-tight outline-none">
          {closed ? "You can't sign in with this account" : "This sign-in link doesn't work"}
        </h1>
        <Notice tone={closed ? "error" : "warning"}>
          {failure?.message ?? "This link is incomplete. Open the link in your sign-in email again, or request a new one."}
        </Notice>
        {closed ? (
          <LinkButton href="/" variant="secondary" size="lg" full>
            Back to the home page
          </LinkButton>
        ) : (
          <LinkButton href="/login" size="lg" full>
            Get a new sign-in link
          </LinkButton>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-2xl font-semibold tracking-tight">Finish signing in</h1>
      <p className="text-muted">Tap the button to sign in to {appName} on this device.</p>
      {failure ? <Notice tone="error">{failure.message}</Notice> : null}
      <Button size="lg" full loading={pending} disabled={token === undefined} onClick={() => void signIn()}>
        Sign in
      </Button>
    </div>
  );
}

function subscribeToHashChanges(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

function readFragment(): string {
  return window.location.hash;
}

/** The token from "#t=...", or null when it is missing or can't be one of ours. */
function tokenFrom(fragment: string): string | null {
  const token = new URLSearchParams(fragment.replace(/^#/, "")).get("t");
  return token && /^[A-Za-z0-9_-]{10,200}$/.test(token) ? token : null;
}

/**
 * Where a verified sign-in goes: onboarding first when the server says so, else the link's `?next=`
 * (anyone can edit a link, so it is checked again here), else the server's choice.
 */
export function landingAfterVerify(serverNext: string, search: string): string {
  return requesterLanding(safeAppPath(serverNext), new URLSearchParams(search).get("next"));
}

/** Only same-app paths: never follow anything that could leave the site. */
function safeAppPath(next: string): string {
  return next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/dashboard";
}

function failureFor(error: unknown): Failure {
  if (!(error instanceof ApiError)) return { kind: "retry", message: "Something went wrong. Please try again." };
  if (error.status === 401) return { kind: "link", message: error.message };
  if (error.status === 400) return { kind: "link", message: "This sign-in link isn't complete. Request a new one." };
  if (error.status === 403) return { kind: "closed", message: error.message };
  return { kind: "retry", message: error.message };
}

/** Moves focus to the new heading when the page switches to an error, so it is announced. */
function focusOnMount(node: HTMLElement | null) {
  node?.focus();
}
