"use client";

import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { ApiError } from "@/lib/api-client";
import type { ChatMessage, ResponderState } from "@/lib/contracts";
import { CONSENT_VERSION } from "@/lib/copy";
import { Chat } from "./Chat";
import { FlowProvider, type Flow } from "./flow";
import { inactiveScreenFor } from "./inactive";
import { Landing, type LandingBusy } from "./Landing";
import { QuickFlow } from "./QuickFlow";
import { SafetyScreen } from "./SafetyForm";
import { Busy, Done, Inactive, LoadError, QuickThanks, SafetyEnd, SelfHarm, Under18 } from "./Screens";
import { apiTransport, previewTransport, type CloseReason, type EndKind, type ResponderTransport } from "./transport";

type LiveState = Extract<ResponderState, { state: "live" }>;
type Screen = "landing" | "quick" | "quickThanks" | "chat" | "done" | "under18" | "safetyEnd" | "selfHarm" | "expired" | "closed";

const GENERIC_ERROR = "Something went wrong. Please try again.";

/**
 * The responder pages (/r/{token}) as one small client app: the server hands over the link's state
 * (contract: ResponderState) and every screen after that is local. In a preview (the owner's own
 * link, or /r/preview without a token) every call is simulated and nothing leaves the browser.
 */
export function ResponderApp({ token, state, appName }: { token: string | null; state: ResponderState; appName: string }) {
  if (state.state === "live") return <LiveApp token={token} link={state} appName={appName} />;
  return <InactiveApp token={token} kind={state.state} appName={appName} />;
}

/** Where a device starts: its own progress on the link, or the landing. */
function startingScreen(link: LiveState): Screen {
  const session = link.session;
  if (!session) return "landing";
  if (session.interview === "active") return "chat";
  if (session.interview === "ended") return "done";
  return session.quickSubmitted ? "quickThanks" : "landing";
}

function LiveApp({ token, link, appName }: { token: string | null; link: LiveState; appName: string }) {
  const router = useRouter();
  const preview = link.preview || token === null;
  const transport = useMemo<ResponderTransport>(
    () =>
      preview || token === null
        ? previewTransport({ firstName: link.firstName, pronoun: link.pronoun, context: link.context })
        : apiTransport(token, link.consentVersion),
    [preview, token, link.firstName, link.pronoun, link.context, link.consentVersion],
  );

  const [screen, setScreen] = useState<Screen>(() => startingScreen(link));
  const [moved, setMoved] = useState(false);
  const [consented, setConsented] = useState(link.session !== null);
  const [chatSeed, setChatSeed] = useState<ChatMessage[]>(link.session?.messages ?? []);
  const [busy, setBusy] = useState<LandingBusy>(null);
  const [error, setError] = useState<string | null>(null);

  const go = useCallback((next: Screen) => {
    setScreen(next);
    setMoved(true);
    setError(null);
    window.scrollTo(0, 0);
  }, []);

  /**
   * The message for a failed call, after any move it calls for: a link that closed or expired
   * meanwhile shows that page (the refusal says which); a device without its 18+ step goes back to
   * the landing; a conflict (this device already did that) reloads the device's own progress from
   * the server.
   */
  const fail = useCallback(
    (failure: unknown): string | null => {
      if (!(failure instanceof ApiError)) return GENERIC_ERROR;
      if (failure.code === "gone") {
        go(inactiveScreenFor(failure.details, link.expiresAt, Date.now()));
        return null;
      }
      if (failure.code === "unauthorized") {
        setConsented(false);
        go("landing");
        setError(failure.message);
      }
      if (failure.code === "conflict") router.refresh();
      return failure.message;
    },
    [go, link.expiresAt, router],
  );

  async function run(kind: Exclude<LandingBusy, null>, work: () => Promise<void>) {
    setBusy(kind);
    setError(null);
    try {
      await work();
    } catch (failure) {
      setError(fail(failure));
    } finally {
      setBusy(null);
    }
  }

  /** The 18+ step happens on the first choice, so a device that only looks never gets a session. */
  async function confirmAdult(): Promise<boolean> {
    if (consented) return true;
    const result = await transport.consent(true);
    if ("ended" in result) {
      go("under18");
      return false;
    }
    setConsented(true);
    return true;
  }

  const chooseQuick = () =>
    run("quick", async () => {
      if (await confirmAdult()) go("quick");
    });

  const startChat = () =>
    run("chat", async () => {
      if (!(await confirmAdult())) return;
      const result = await transport.startChat();
      setChatSeed(result.messages);
      go("chat");
    });

  const under18 = () =>
    run("under_18", async () => {
      await transport.consent(false);
      setConsented(false);
      go("under18");
    });

  const closeLink = async (reason: CloseReason): Promise<string | null> => {
    try {
      await transport.close(reason);
      go("closed");
      return null;
    } catch (failure) {
      return fail(failure);
    }
  };

  const chatEnded = (kind: Exclude<EndKind, "closing">) => go(kind === "safety" ? "safetyEnd" : kind === "self_harm" ? "selfHarm" : "under18");

  const { safetyOpen, openSafety, closeSafety } = useSafetyOverlay(setMoved);

  const flow = useMemo<Flow>(
    () => ({ preview, appName, firstName: link.firstName, focusHeadings: moved, openSafety }),
    [preview, appName, link.firstName, moved, openSafety],
  );

  return (
    <FlowProvider value={flow}>
      <div hidden={safetyOpen} className="flex flex-1 flex-col">
        {screen === "landing" ? (
          <Landing
            link={link}
            consented={consented}
            busy={busy}
            error={error}
            onQuick={chooseQuick}
            onChat={startChat}
            onUnder18={under18}
            onClose={closeLink}
          />
        ) : screen === "quick" ? (
          <QuickFlow context={link.context} transport={transport} onSent={() => go("quickThanks")} onBack={() => go("landing")} onFailure={fail} />
        ) : screen === "quickThanks" ? (
          <QuickThanks
            firstName={link.firstName}
            starting={busy === "chat"}
            error={error}
            onStartChat={startChat}
            onNoThanks={() => go("done")}
            onClose={closeLink}
          />
        ) : screen === "chat" ? (
          <Chat initialMessages={chatSeed} transport={transport} onEnded={chatEnded} onFailure={fail} />
        ) : screen === "done" ? (
          <Done firstName={link.firstName} onClose={closeLink} />
        ) : screen === "under18" ? (
          <Under18 />
        ) : screen === "safetyEnd" ? (
          <SafetyEnd transport={transport} onFailure={fail} />
        ) : screen === "selfHarm" ? (
          <SelfHarm />
        ) : (
          <Inactive kind={screen} />
        )}
      </div>
      {safetyOpen ? <SafetyScreen transport={transport} onFailure={fail} onBack={closeSafety} /> : null}
    </FlowProvider>
  );
}

/**
 * The page for a device over its rate limit on the link (/r/{token} renders it instead of the flow).
 * It shows nothing about the link, which the refused call never looked up.
 */
export function BusyApp({ token, message, appName }: { token: string; message: string; appName: string }) {
  return (
    <MessageApp token={token} appName={appName}>
      <Busy message={message} retryHref={`/r/${encodeURIComponent(token)}`} />
    </MessageApp>
  );
}

/**
 * The responder error page: a retry, and the safety form over it. The page has no server config, so
 * the header shows no app name.
 */
export function ErrorApp({ token, onRetry }: { token: string | null; onRetry: () => void }) {
  return (
    <MessageApp token={token} appName="">
      <LoadError onRetry={onRetry} />
    </MessageApp>
  );
}

/** Expired and closed links: the message, and the safety form, which still works there. */
function InactiveApp({ token, kind, appName }: { token: string | null; kind: "expired" | "closed"; appName: string }) {
  return (
    <MessageApp token={token} appName={appName}>
      <Inactive kind={kind} />
    </MessageApp>
  );
}

/** A screen that knows the link only by its token, with the safety form over it (posted with that token). */
function MessageApp({ token, appName, children }: { token: string | null; appName: string; children: ReactNode }) {
  const [moved, setMoved] = useState(false);
  const { safetyOpen, openSafety, closeSafety } = useSafetyOverlay(setMoved);
  const transport = useMemo(() => (token ? apiTransport(token, CONSENT_VERSION) : null), [token]);
  const fail = useCallback((failure: unknown) => (failure instanceof ApiError ? failure.message : GENERIC_ERROR), []);
  const flow = useMemo<Flow>(
    () => ({ preview: false, appName, firstName: null, focusHeadings: moved, openSafety: transport ? openSafety : null }),
    [appName, moved, openSafety, transport],
  );
  return (
    <FlowProvider value={flow}>
      <div hidden={safetyOpen} className="flex flex-1 flex-col">
        {children}
      </div>
      {safetyOpen && transport ? <SafetyScreen transport={transport} onFailure={fail} onBack={closeSafety} /> : null}
    </FlowProvider>
  );
}

/**
 * The safety form opens over the current screen, which stays mounted (hidden) so nothing on it is
 * lost: quick picks, a chat draft. Closing returns focus to whatever opened the form.
 */
function useSafetyOverlay(setMoved: (moved: boolean) => void) {
  const [safetyOpen, setSafetyOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const openSafety = useCallback(() => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSafetyOpen(true);
    setMoved(true);
    window.scrollTo(0, 0);
  }, [setMoved]);
  const closeSafety = useCallback(() => {
    setSafetyOpen(false);
    requestAnimationFrame(() => opener.current?.focus());
  }, []);
  return { safetyOpen, openSafety, closeSafety };
}
