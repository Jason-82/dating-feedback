import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { readFormFields } from "@/app/api/auth/oauth/_lib/sign-in";
import { POST as requestSignInLink } from "@/app/api/auth/magic-link/route";
import { readBodyText, readJson } from "@/server/http";
import { createTestContext, type TestContext } from "../helpers/context";
import { useContextForRoutes } from "../helpers/http";

/**
 * Request body caps (security review P4). Next.js puts no size limit on route handler bodies, so
 * a body sent chunked, with no Content-Length, has to be refused while it is being read, not after.
 */

const JSON_CAP = 16_384; // readJson's default
const FORM_CAP = 16_384; // Apple's form_post cap in sign-in.ts
const KIB = 1024;

interface Source {
  request: Request;
  /** Chunks the reader has pulled from the body so far. */
  pulls: () => number;
  cancelled: () => boolean;
}

/**
 * A POST whose body is a stream of `chunks` (generated on demand, so a huge body costs nothing
 * unless it is read). High-water mark 0: the stream pulls a chunk only when the reader asks for
 * one, so `pulls()` counts exactly what was read.
 */
function streamedPost(chunks: Iterable<Uint8Array>, headers: Record<string, string> = {}): Source {
  const iterator = chunks[Symbol.iterator]();
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const next = iterator.next();
        if (next.done) return controller.close();
        pulls += 1;
        controller.enqueue(next.value);
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request("http://localhost:3000/api/test", {
    method: "POST",
    headers: { origin: "http://localhost:3000", ...headers },
    body,
    // @ts-expect-error Node's fetch needs duplex for a streamed body; the DOM typings don't know it
    duplex: "half",
  });
  return { request, pulls: () => pulls, cancelled: () => cancelled };
}

/** `count` chunks of `size` bytes of "a"; 64 MiB unless told otherwise. */
function* filler(size: number, count = (64 * KIB * KIB) / size): Generator<Uint8Array> {
  const chunk = new Uint8Array(size).fill(0x61);
  for (let i = 0; i < count; i += 1) yield chunk;
}

/** Splits text into pieces of `size` bytes, cutting through multi-byte characters on purpose. */
function* bytesOf(text: string, size: number): Generator<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  for (let start = 0; start < bytes.length; start += size) yield bytes.slice(start, start + size);
}

describe("readJson and readFormFields with a body that has no Content-Length", () => {
  it("readJson stops reading and cancels the stream at the first chunk past the cap", async () => {
    const body = streamedPost(filler(KIB), { "content-type": "application/json" });
    expect(body.request.headers.get("content-length")).toBeNull();

    await expect(readJson(body.request, z.object({ email: z.string() }))).rejects.toMatchObject({ code: "payload_too_large", status: 413 });
    // 16 chunks fill the cap exactly; the 17th goes over it. Nothing after that is read.
    expect(body.pulls()).toBe(JSON_CAP / KIB + 1);
    expect(body.cancelled()).toBe(true);
  });

  it("readJson reads at most the cap plus one chunk however large the chunks are", async () => {
    const body = streamedPost(filler(KIB * KIB));
    await expect(readJson(body.request, z.object({}))).rejects.toMatchObject({ code: "payload_too_large" });
    expect(body.pulls()).toBe(1);
    expect(body.cancelled()).toBe(true);
  });

  it("readFormFields does the same with Apple's form_post cap", async () => {
    const body = streamedPost(filler(KIB), { "content-type": "application/x-www-form-urlencoded" });
    await expect(readFormFields(body.request)).rejects.toMatchObject({ code: "payload_too_large", status: 413 });
    expect(body.pulls()).toBe(FORM_CAP / KIB + 1);
    expect(body.cancelled()).toBe(true);
  });

  it("refuses at once even when the body's source never finishes cancelling", async () => {
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(new Uint8Array(JSON_CAP + 1));
        },
        cancel: () => new Promise<void>(() => undefined),
      },
      { highWaterMark: 0 },
    );
    // @ts-expect-error Node's fetch needs duplex for a streamed body; the DOM typings don't know it
    const request = new Request("http://localhost:3000/api/test", { method: "POST", body, duplex: "half" });

    const outcome = readJson(request, z.object({})).then(
      () => "parsed",
      (error: { code?: string }) => error.code,
    );
    const stillWaiting = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1000));
    expect(await Promise.race([outcome, stillWaiting])).toBe("payload_too_large");
  });

  it("takes a body of exactly the cap and refuses one byte more", async () => {
    const exact = streamedPost(filler(KIB, JSON_CAP / KIB));
    expect(await readBodyText(exact.request, JSON_CAP)).toBe("a".repeat(JSON_CAP));
    expect(exact.cancelled()).toBe(false);

    const over = streamedPost([...filler(KIB, JSON_CAP / KIB), new Uint8Array([0x61])]);
    await expect(readBodyText(over.request, JSON_CAP)).rejects.toMatchObject({ code: "payload_too_large" });
    expect(over.cancelled()).toBe(true);
  });
});

describe("readJson and readFormFields under the cap", () => {
  it("parse a chunked JSON body as before, even with characters cut between chunks", async () => {
    const value = { email: "josé@example.com", note: "🙂 ok" };
    const body = streamedPost(bytesOf(JSON.stringify(value), 3), { "content-type": "application/json" });
    expect(await readJson(body.request, z.object({ email: z.string(), note: z.string() }))).toEqual(value);
  });

  it("parse ordinary bodies as before: JSON, an empty body, bad JSON and failed validation", async () => {
    const post = (body?: string) => new Request("http://localhost:3000/api/test", { method: "POST", body });
    const schema = z.object({ email: z.string() });

    expect(await readJson(post(JSON.stringify({ email: "a@example.com" })), schema)).toEqual({ email: "a@example.com" });
    expect(await readJson(post(), z.object({}))).toEqual({});
    await expect(readJson(post("{not json"), schema)).rejects.toMatchObject({ code: "bad_request", message: "Request body must be JSON." });
    await expect(readJson(post(JSON.stringify({ email: 4 })), schema)).rejects.toMatchObject({ code: "bad_request", message: "Invalid request: email." });
  });

  it("readFormFields reads Apple's fields from a chunked form body", async () => {
    const form = new URLSearchParams({ code: "c0de", state: "st4te", user: JSON.stringify({ name: { firstName: "Zoë" } }) }).toString();
    const fields = await readFormFields(streamedPost(bytesOf(form, 5)).request);
    expect(fields.get("code")).toBe("c0de");
    expect(fields.get("state")).toBe("st4te");
    expect(fields.get("user")).toContain("Zoë");
  });
});

describe("a declared Content-Length over the cap", () => {
  it("is refused without reading the body", async () => {
    const json = streamedPost(filler(KIB), { "content-length": String(JSON_CAP + 1) });
    await expect(readJson(json.request, z.object({}))).rejects.toMatchObject({ code: "payload_too_large" });
    expect(json.pulls()).toBe(0);

    const form = streamedPost(filler(KIB), { "content-length": String(64 * KIB * KIB) });
    await expect(readFormFields(form.request)).rejects.toMatchObject({ code: "payload_too_large" });
    expect(form.pulls()).toBe(0);
  });
});

describe("POST /api/auth/magic-link with an endless chunked body", () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
    useContextForRoutes(t.ctx);
  });
  beforeEach(async () => {
    await t.reset();
  });
  afterAll(async () => {
    await t.close();
  });

  it("answers 413 before signing anyone in, having read no more than the cap and one chunk", async () => {
    const body = streamedPost(filler(4 * KIB), { "content-type": "application/json" });

    const response = await requestSignInLink(body.request, { params: Promise.resolve({}) });

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: { code: "payload_too_large", message: "Request is too large." } });
    expect(body.pulls()).toBe(JSON_CAP / (4 * KIB) + 1);
    expect(body.cancelled()).toBe(true);
    expect(t.email.sent).toHaveLength(0);
  });
});
