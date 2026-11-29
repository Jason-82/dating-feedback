"use client";

import { useEffect, useRef, useState } from "react";
import { Button, Notice, cx } from "@/components/ui";
import type { ChatMessage } from "@/lib/contracts";
import { CHOICE_CHAT, THANK_YOU } from "@/lib/copy";
import { INTERVIEW_LIMITS } from "@/lib/domain";
import { Frame, SafetyHeaderLink, ScreenHeading } from "./flow";
import type { EndKind, ResponderTransport, TurnResult } from "./transport";

const MAX_CHARS = INTERVIEW_LIMITS.maxAnswerChars;
/** The counter shows once an answer gets this close to the limit. */
const COUNTER_FROM = MAX_CHARS - 200;

/**
 * The AI interview (spec: Responder: interview): the interviewer's messages on one side, the
 * responder's on the other, one answer box. "done" or End stops it at any point. The server decides
 * how it ends; a closing stays here with the thank-you, any other ending hands over to its screen.
 *
 * End can be tapped while an answer is still with the model, and the server still applies a flag
 * the model raises on that answer (safety can't depend on timing). So a safety, self-harm or minor
 * ending wins whenever it arrives, even after End's closing, and a closing waits until no answer is
 * on its way: its thank-you says "You can close this page", which mustn't come before the 988 or
 * safety screen that answer may still bring.
 */
export function Chat({
  initialMessages,
  transport,
  onEnded,
  onFailure,
}: {
  initialMessages: ChatMessage[];
  transport: ResponderTransport;
  /** A safety, self-harm or minor ending: the page shows that ending's fixed screen. */
  onEnded: (kind: Exclude<EndKind, "closing">) => void;
  onFailure: (error: unknown) => string | null;
}) {
  const [messages, setMessages] = useState<ChatMessage[]>(initialMessages);
  const [draft, setDraft] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [ending, setEnding] = useState(false);
  const [finished, setFinished] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Refs, because a reply is applied by the call that sent it, which sees only its own render's state.
  // "closed": a closing came (it shows once no answer is pending); "handed_over": onEnded was called.
  const outcome = useRef<"open" | "closed" | "handed_over">("open");
  const answerPending = useRef(false);
  const closingMessages = useRef<ChatMessage[]>([]);
  const bottom = useRef<HTMLDivElement>(null);
  const answerBox = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [messages.length, waiting, finished]);

  function apply(result: TurnResult) {
    if (outcome.current === "handed_over") return;
    const flagged = flaggedEnding(result);
    if (flagged) {
      outcome.current = "handed_over";
      onEnded(flagged);
      return;
    }
    // After a closing, a late reply (a question the model wrote before End) is dropped.
    if (outcome.current === "closed") return;
    if (!result.ended) {
      setMessages((current) => [...current, ...result.messages]);
      return;
    }
    outcome.current = "closed";
    closingMessages.current = result.messages;
  }

  function showClosingOnceSettled() {
    if (outcome.current !== "closed" || answerPending.current) return;
    const closing = closingMessages.current;
    closingMessages.current = [];
    if (closing.length > 0) setMessages((current) => [...current, ...closing]);
    setFinished(true);
  }

  async function send() {
    const text = draft.trim();
    if (!text || waiting || outcome.current !== "open") return;
    // Keep the keyboard up on phones: tapping Send would otherwise move focus to the button.
    answerBox.current?.focus();
    setMessages((current) => [...current, { role: "responder", text }]);
    setDraft("");
    setWaiting(true);
    answerPending.current = true;
    setError(null);
    try {
      apply(await transport.sendAnswer(text));
    } catch (failure) {
      if (outcome.current === "open") {
        // Nothing was answered: take the message back so it can be sent again.
        setMessages((current) => current.slice(0, -1));
        setDraft(text);
        setError(onFailure(failure));
      }
    } finally {
      answerPending.current = false;
      setWaiting(false);
      showClosingOnceSettled();
    }
  }

  async function end() {
    if (outcome.current !== "open") return;
    setEnding(true);
    setError(null);
    try {
      apply(await transport.endChat());
    } catch (failure) {
      if (outcome.current === "open") setError(onFailure(failure));
    } finally {
      // Once its closing is in, End stays busy until the closing shows (after any pending answer).
      if (outcome.current === "open") setEnding(false);
      showClosingOnceSettled();
    }
  }

  const remaining = MAX_CHARS - draft.length;

  return (
    <Frame
      header={
        <>
          <ScreenHeading size="bar">{CHOICE_CHAT.title}</ScreenHeading>
          <SafetyHeaderLink />
        </>
      }
      footer={
        finished ? undefined : (
          <form
            method="post"
            onSubmit={(event) => {
              event.preventDefault();
              void send();
            }}
          >
            {error ? (
              <Notice tone="error" className="mb-3">
                {error}
              </Notice>
            ) : null}
            <label htmlFor="chat-answer" className="sr-only">
              Your answer
            </label>
            <textarea
              ref={answerBox}
              id="chat-answer"
              rows={2}
              maxLength={MAX_CHARS}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                // Ctrl or Cmd + Enter sends; a plain Enter is a new line (phone keyboards).
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void send();
                }
              }}
              aria-describedby="chat-answer-count"
              placeholder="Type your answer"
              className="block max-h-40 min-h-12 w-full resize-none rounded-xl border border-line bg-surface px-3 py-2.5 text-base text-foreground placeholder:text-muted focus:border-accent focus:outline-none"
            />
            <div className="mt-2 flex items-center justify-between gap-3">
              <p id="chat-answer-count" className={cx("text-xs", remaining <= 50 ? "text-negative" : "text-muted")}>
                {draft.length >= COUNTER_FROM ? `${remaining} characters left` : ""}
              </p>
              <div className="flex gap-2">
                <Button variant="secondary" loading={ending} onClick={() => void end()}>
                  End
                </Button>
                <Button type="submit" disabled={waiting || draft.trim() === ""}>
                  Send
                </Button>
              </div>
            </div>
          </form>
        )
      }
    >
      <div role="log" aria-label="Chat" className="flex flex-col gap-3 pt-2">
        {messages.map((message, index) => (
          <Bubble key={index} message={message} />
        ))}
      </div>
      <div role="status" aria-live="polite" className="mt-3">
        {waiting ? <Typing /> : null}
      </div>
      {finished ? (
        <div className="mt-6 rounded-2xl border border-line bg-surface p-4">
          <p className="text-lg font-semibold">{THANK_YOU}</p>
          <p className="mt-1 text-sm text-muted">You can close this page.</p>
        </div>
      ) : null}
      <div ref={bottom} />
    </Frame>
  );
}

/** The ending that has a screen of its own (safety, self-harm, minor), if the result brings one. */
function flaggedEnding(result: TurnResult): Exclude<EndKind, "closing"> | null {
  return result.endKind === null || result.endKind === "closing" ? null : result.endKind;
}

function Bubble({ message }: { message: ChatMessage }) {
  const mine = message.role === "responder";
  return (
    <div
      className={cx(
        "max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-4 py-2.5",
        mine ? "self-end rounded-br-md bg-accent text-accent-foreground" : "self-start rounded-bl-md bg-surface-2",
      )}
    >
      <span className="sr-only">{mine ? "You: " : "Interviewer: "}</span>
      {message.text}
    </div>
  );
}

function Typing() {
  return (
    <div className="inline-flex items-center gap-1 rounded-2xl rounded-bl-md bg-surface-2 px-4 py-3">
      <span className="sr-only">The interviewer is typing</span>
      {["", "[animation-delay:150ms]", "[animation-delay:300ms]"].map((delay) => (
        <span key={delay} aria-hidden className={cx("size-1.5 animate-bounce rounded-full bg-muted motion-reduce:animate-none", delay)} />
      ))}
    </div>
  );
}
