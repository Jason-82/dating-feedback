import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isValidElement, type ReactElement } from "react";
import { eq } from "drizzle-orm";
import { interviews } from "@/server/db/schema";
import { Chat } from "@/app/r/_components/Chat";
import type { EndKind, ResponderTransport, TurnResult } from "@/app/r/_components/transport";
import type { ChatMessage } from "@/lib/contracts";
import { INTERVIEW_SAFETY_MESSAGE, INTERVIEW_SELF_HARM_MESSAGE, interviewClosing, THANK_YOU, UNDER_18_MESSAGE } from "@/lib/copy";
import { createTestContext, type TestContext } from "../../helpers/context";
import { useContextForRoutes } from "../../helpers/http";
import { Device, makeLink, replyJson, resetAll } from "./support";

/**
 * Tapping End while an answer is still with the model (responder review R3). The server still
 * applies a flag the model raises on that answer and returns its fixed ending after End's closing,
 * so the chat must hand over to the 988, safety or under-18 screen whichever reply comes first, and
 * must not show the thank-you ("You can close this page") while that answer could still bring one.
 *
 * Drives the real Chat component without a DOM: React's three hooks are swapped for a small store,
 * Chat() is called as a function to render, and the handlers are taken from the element tree it
 * returns (the answer box's onChange, the form's onSubmit, the End button's onClick).
 */

const hooks = vi.hoisted(() => {
  const store: { slots: unknown[]; index: number } = { slots: [], index: 0 };
  return {
    store,
    reset() {
      store.slots = [];
      store.index = 0;
    },
    useState<T>(initial: T | (() => T)) {
      const i = store.index++;
      if (!(i in store.slots)) store.slots[i] = typeof initial === "function" ? (initial as () => T)() : initial;
      const set = (value: T | ((previous: T) => T)) => {
        store.slots[i] = typeof value === "function" ? (value as (previous: T) => T)(store.slots[i] as T) : value;
      };
      return [store.slots[i] as T, set] as const;
    },
    useRef<T>(initial: T) {
      const i = store.index++;
      if (!(i in store.slots)) store.slots[i] = { current: initial };
      return store.slots[i] as { current: T };
    },
    useEffect() {
      store.index++;
    },
  };
});

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, useState: hooks.useState, useRef: hooks.useRef, useEffect: hooks.useEffect };
});

type Element = ReactElement<Record<string, unknown>>;
type FlagKind = Exclude<EndKind, "closing">;

const ANSWER = "Honestly lately everything feels pointless and heavy for me.";
const CLOSING_TEXT = interviewClosing("Alex");
const CLOSING: TurnResult = { messages: [{ role: "interviewer", text: CLOSING_TEXT }], ended: true, endKind: "closing" };
/** What the answer's call returns when End came first and the model raised no flag. */
const ENDED_MEANWHILE: TurnResult = { messages: [], ended: true, endKind: "closing" };
const FLAGGED: Record<FlagKind, TurnResult> = {
  safety: { messages: [{ role: "interviewer", text: INTERVIEW_SAFETY_MESSAGE }], ended: true, endKind: "safety" },
  self_harm: { messages: [{ role: "interviewer", text: INTERVIEW_SELF_HARM_MESSAGE }], ended: true, endKind: "self_harm" },
  minor: { messages: [{ role: "interviewer", text: UNDER_18_MESSAGE }], ended: true, endKind: "minor" },
};
const FLAG_KINDS = Object.keys(FLAGGED) as FlagKind[];

function findAll(node: unknown, match: (element: Element) => boolean, found: Element[] = []): Element[] {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, match, found);
    return found;
  }
  if (!isValidElement(node)) return found;
  const element = node as Element;
  if (match(element)) found.push(element);
  for (const value of Object.values(element.props ?? {})) {
    if (Array.isArray(value) || isValidElement(value)) findAll(value, match, found);
  }
  return found;
}

function find(node: unknown, match: (element: Element) => boolean): Element {
  const [element] = findAll(node, match);
  if (!element) throw new Error("element not found");
  return element;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets every pending promise callback run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** The Chat with this transport, plus what a responder does and sees. */
function mountChat(transport: Pick<ResponderTransport, "sendAnswer" | "endChat">, initialMessages: ChatMessage[] = []) {
  hooks.reset();
  const onEnded = vi.fn<(kind: FlagKind) => void>();
  const onFailure = vi.fn((): string | null => "Something went wrong.");
  const props = { initialMessages, transport: transport as ResponderTransport, onEnded, onFailure };
  const render = (): Element => {
    hooks.store.index = 0;
    return Chat(props) as Element;
  };
  const endButton = () => find(render(), (element) => element.props.children === "End");
  return {
    onEnded,
    onFailure,
    endButton,
    /** Types an answer and taps Send. */
    send(text: string) {
      (find(render(), (element) => element.type === "textarea").props.onChange as (event: unknown) => void)({ target: { value: text } });
      (find(render(), (element) => element.type === "form").props.onSubmit as (event: unknown) => void)({ preventDefault() {} });
    },
    tapEnd() {
      (endButton().props.onClick as () => void)();
    },
    /** The chat's messages, in order. */
    messages: () => findAll(render(), (element) => element.props.message !== undefined).map((element) => (element.props.message as ChatMessage).text),
    showsThankYou: () => findAll(render(), (element) => element.props.children === THANK_YOU).length > 0,
  };
}

/** A transport whose answer stays with the "model" until the test settles it. */
function pendingAnswerTransport(endResult: () => Promise<TurnResult> = async () => CLOSING) {
  const answer = deferred<TurnResult>();
  const transport = { sendAnswer: vi.fn(() => answer.promise), endChat: vi.fn(endResult) };
  return { answer, transport };
}

describe("Chat: End tapped while an answer is with the model", () => {
  it("keeps End usable while the answer is pending", async () => {
    const { transport } = pendingAnswerTransport();
    const chat = mountChat(transport);
    chat.send(ANSWER);
    await settle();

    expect(transport.sendAnswer).toHaveBeenCalledWith(ANSWER);
    expect(chat.endButton().props).toMatchObject({ loading: false });
    expect(chat.endButton().props.disabled).toBeUndefined();
    chat.tapEnd();
    await settle();
    expect(transport.endChat).toHaveBeenCalledTimes(1);
  });

  it.each(FLAG_KINDS)("hands over to the %s screen when that ending comes after End's closing", async (kind) => {
    const { answer, transport } = pendingAnswerTransport();
    const chat = mountChat(transport);
    chat.send(ANSWER);
    await settle();
    chat.tapEnd();
    await settle();

    // End's closing is in, but the answer could still bring a flagged ending: no thank-you yet.
    expect(chat.showsThankYou()).toBe(false);
    expect(chat.messages()).not.toContain(CLOSING_TEXT);
    expect(chat.endButton().props).toMatchObject({ loading: true });

    answer.resolve(FLAGGED[kind]);
    await settle();
    expect(chat.onEnded).toHaveBeenCalledTimes(1);
    expect(chat.onEnded).toHaveBeenCalledWith(kind);
    expect(chat.showsThankYou()).toBe(false);
  });

  it.each(FLAG_KINDS)("ignores End's closing when the %s ending comes first", async (kind) => {
    const endCall = deferred<TurnResult>();
    const { answer, transport } = pendingAnswerTransport(() => endCall.promise);
    const chat = mountChat(transport);
    chat.send(ANSWER);
    await settle();
    chat.tapEnd();
    await settle();

    answer.resolve(FLAGGED[kind]);
    await settle();
    expect(chat.onEnded).toHaveBeenCalledWith(kind);
    endCall.resolve(CLOSING);
    await settle();
    expect(chat.onEnded).toHaveBeenCalledTimes(1);
    expect(chat.showsThankYou()).toBe(false);
  });

  it("ignores End's refusal when the flagged ending had already ended the chat", async () => {
    const endCall = deferred<TurnResult>();
    const { answer, transport } = pendingAnswerTransport(() => endCall.promise);
    const chat = mountChat(transport);
    chat.send(ANSWER);
    await settle();
    chat.tapEnd();
    await settle();

    answer.resolve(FLAGGED.self_harm);
    await settle();
    endCall.reject(new Error("This chat has already ended."));
    await settle();
    expect(chat.onEnded).toHaveBeenCalledTimes(1);
    expect(chat.onFailure).not.toHaveBeenCalled();
  });

  it("shows the closing and the thank-you once the answer comes back without a flag", async () => {
    const { answer, transport } = pendingAnswerTransport();
    const chat = mountChat(transport);
    chat.send(ANSWER);
    await settle();
    chat.tapEnd();
    await settle();
    expect(chat.showsThankYou()).toBe(false);

    answer.resolve(ENDED_MEANWHILE);
    await settle();
    expect(chat.showsThankYou()).toBe(true);
    expect(chat.messages()).toEqual([ANSWER, CLOSING_TEXT]);
    expect(chat.onEnded).not.toHaveBeenCalled();
  });

  it("drops a question the model wrote before End, and closes", async () => {
    const { answer, transport } = pendingAnswerTransport();
    const chat = mountChat(transport);
    chat.send(ANSWER);
    await settle();
    chat.tapEnd();
    await settle();

    answer.resolve({ messages: [{ role: "interviewer", text: "What made it feel that way?" }], ended: false, endKind: null });
    await settle();
    expect(chat.messages()).toEqual([ANSWER, CLOSING_TEXT]);
    expect(chat.showsThankYou()).toBe(true);
  });

  it("closes when the answer's call fails after End, without taking the answer back", async () => {
    const { answer, transport } = pendingAnswerTransport();
    const chat = mountChat(transport);
    chat.send(ANSWER);
    await settle();
    chat.tapEnd();
    await settle();

    answer.reject(new Error("network"));
    await settle();
    expect(chat.showsThankYou()).toBe(true);
    expect(chat.messages()).toEqual([ANSWER, CLOSING_TEXT]);
    expect(chat.onFailure).not.toHaveBeenCalled();
  });

  it("shows the thank-you at once when End is tapped with no answer pending", async () => {
    const { transport } = pendingAnswerTransport();
    const chat = mountChat(transport);
    chat.tapEnd();
    await settle();

    expect(chat.showsThankYou()).toBe(true);
    expect(chat.messages()).toEqual([CLOSING_TEXT]);
    expect(chat.onEnded).not.toHaveBeenCalled();
  });

  it("hands over a flagged answer when End wasn't tapped", async () => {
    const { answer, transport } = pendingAnswerTransport();
    const chat = mountChat(transport);
    chat.send(ANSWER);
    answer.resolve(FLAGGED.self_harm);
    await settle();

    expect(chat.onEnded).toHaveBeenCalledWith("self_harm");
    expect(transport.endChat).not.toHaveBeenCalled();
  });
});

describe("Chat: End tapped during the model call, through the real routes", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
    useContextForRoutes(t.ctx);
  });
  beforeEach(async () => {
    await resetAll(t);
  });
  afterAll(async () => {
    await t.close();
  });

  it.each([
    ["self_harm", { self_harm_flag: true }],
    ["safety", { safety_flag: true }],
  ] as const)("shows the %s screen although End's closing came back first", async (kind, flag) => {
    const link = await makeLink(t);
    const device = new Device(link.token);
    await device.consent();
    const started = await device.call("interview");
    expect(started.status).toBe(200);

    const calls: { answer?: Promise<TurnResult>; end?: Promise<TurnResult> } = {};
    const turn = async (route: "message" | "end", body?: unknown): Promise<TurnResult> => {
      const response = await device.call(route, body);
      expect(response.status, route).toBe(200);
      return response.json as TurnResult;
    };
    const chat = mountChat(
      {
        sendAnswer: (text) => (calls.answer = turn("message", { text })),
        endChat: () => (calls.end = turn("end")),
      },
      (started.json as TurnResult).messages,
    );

    let whileModelWrites: { endKind: TurnResult["endKind"]; thankYou: boolean } | undefined;
    t.llm.setHandler("interview_turn", async () => {
      // The responder taps End while the model is writing; End's closing comes back first.
      chat.tapEnd();
      const ended = await calls.end!;
      await settle();
      whileModelWrites = { endKind: ended.endKind, thankYou: chat.showsThankYou() };
      return replyJson({ message: "Thank you.", ...flag });
    });

    chat.send(ANSWER);
    await calls.answer;
    await settle();

    expect(whileModelWrites).toEqual({ endKind: "closing", thankYou: false });
    expect(chat.onEnded).toHaveBeenCalledTimes(1);
    expect(chat.onEnded).toHaveBeenCalledWith(kind);
    const [row] = await t.ctx.db.select().from(interviews).where(eq(interviews.requestId, link.requestId));
    expect(row).toMatchObject({ endReason: "responder_done", ...(kind === "self_harm" ? { selfHarmFlag: true } : { safetyFlag: true }) });
  });
});
