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
  // A reply can arrive after End was tapped; once the chat is over, late replies are ignored.
  const over = useRef(false);
  const bottom = useRef<HTMLDivElement>(null);
  const answerBox = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [messages.length, waiting, finished]);

  function apply(result: TurnResult) {
    if (over.current) return;
    setMessages((current) => [...current, ...result.messages]);
    if (!result.ended) return;
    over.current = true;
    if (result.endKind === null || result.endKind === "closing") setFinished(true);
    else onEnded(result.endKind);
  }

  async function send() {
    const text = draft.trim();
    if (!text || waiting || over.current) return;
    // Keep the keyboard up on phones: tapping Send would otherwise move focus to the button.
    answerBox.current?.focus();
    setMessages((current) => [...current, { role: "responder", text }]);
    setDraft("");
    setWaiting(true);
    setError(null);
    try {
      apply(await transport.sendAnswer(text));
    } catch (failure) {
      if (over.current) return;
      // Nothing was answered: take the message back so it can be sent again.
      setMessages((current) => current.slice(0, -1));
      setDraft(text);
      setError(onFailure(failure));
    } finally {
      setWaiting(false);
    }
  }

  async function end() {
    if (over.current) return;
    setEnding(true);
    setError(null);
    try {
      apply(await transport.endChat());
    } catch (failure) {
      if (!over.current) setError(onFailure(failure));
    } finally {
      setEnding(false);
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
