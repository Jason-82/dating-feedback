import { useMemo, useSyncExternalStore } from "react";
import type { ResponderContext } from "@/lib/domain";

/**
 * This browser's copy of a feedback link (spec: Requester: send the feedback link, step 2; Open
 * decisions: "Copying a link again"). The raw link exists only in the response that made it: the
 * server keeps a hash. The date page hands it to the link-ready page through sessionStorage, and
 * the link-ready page keeps a copy in localStorage under the date's id, with its expiry, so "Copy
 * link again" works from this browser while the link is live.
 *
 * Only the URL, its expiry and the link's context are kept: never a label or a name. Storage can
 * be missing, full or blocked, so every access is wrapped and a failure only means "not stored".
 * Client-only: import it from Client Components.
 */

export interface StoredLink {
  url: string;
  expiresAt: string;
  /** What the link was made for, so "Preview what they'll see" opens the right preview. */
  context: ResponderContext;
}

const HANDOFF_PREFIX = "date-feedback:new-link:";
const KEEP_PREFIX = "date-feedback:link:";
/** Fired on this window after a write, so components reading the store see it at once. */
const CHANGE_EVENT = "date-feedback:links-changed";

type StorageKind = "session" | "local";

function storage(kind: StorageKind): Storage | null {
  try {
    return kind === "session" ? window.sessionStorage : window.localStorage;
  } catch {
    return null;
  }
}

function read(kind: StorageKind, key: string): string | null {
  try {
    return storage(kind)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(kind: StorageKind, key: string, value: string): boolean {
  try {
    const store = storage(kind);
    if (!store) return false;
    store.setItem(key, value);
    return store.getItem(key) === value;
  } catch {
    return false;
  }
}

function remove(kind: StorageKind, key: string): void {
  try {
    storage(kind)?.removeItem(key);
  } catch {
    // Nothing to do: a store we can't reach holds nothing we can remove.
  }
}

function keysWithPrefix(kind: StorageKind, prefix: string): string[] {
  try {
    const store = storage(kind);
    if (!store) return [];
    const keys: string[] = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    return keys;
  } catch {
    return [];
  }
}

function announceChange(): void {
  try {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  } catch {
    // Older browsers without the Event constructor still see the change on the next render.
  }
}

/** The stored value if it is a well-formed link that hasn't expired; null otherwise. */
export function parseStoredLink(raw: string | null, nowMs: number = Date.now()): StoredLink | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<StoredLink>;
    if (typeof value.url !== "string" || !/^https?:\/\//.test(value.url)) return null;
    if (typeof value.expiresAt !== "string") return null;
    const expiresMs = Date.parse(value.expiresAt);
    if (Number.isNaN(expiresMs) || expiresMs <= nowMs) return null;
    const context: ResponderContext = value.context === "ended_after_dates" ? "ended_after_dates" : "single_date";
    return { url: value.url, expiresAt: value.expiresAt, context };
  } catch {
    return null;
  }
}

/** Passes a just-made link to the link-ready page. False when this tab can't store it. */
export function handOffNewLink(dateId: string, link: StoredLink): boolean {
  const ok = write("session", HANDOFF_PREFIX + dateId, JSON.stringify(link));
  if (ok) announceChange();
  return ok;
}

/**
 * Keeps the link for "Copy link again" and drops the hand-off copy once it is safely kept. False
 * when this browser can't keep it (the hand-off copy then stays for this tab).
 */
export function keepLink(dateId: string, link: StoredLink): boolean {
  const ok = write("local", KEEP_PREFIX + dateId, JSON.stringify(link));
  if (ok) remove("session", HANDOFF_PREFIX + dateId);
  announceChange();
  return ok;
}

/** The raw stored value for a date: the hand-off copy first, then the kept one. Expired values read as null. */
export function readStoredLinkRaw(dateId: string): string | null {
  for (const [kind, key] of [
    ["session", HANDOFF_PREFIX + dateId],
    ["local", KEEP_PREFIX + dateId],
  ] as const) {
    const raw = read(kind, key);
    if (parseStoredLink(raw)) return raw;
  }
  return null;
}

/** Whether the value came from the hand-off (made in this tab and not yet kept). */
export function isHandOff(dateId: string): boolean {
  return parseStoredLink(read("session", HANDOFF_PREFIX + dateId)) !== null;
}

/** Forgets one date's link, e.g. when the date is deleted or its link is no longer live. */
export function forgetLink(dateId: string): void {
  remove("session", HANDOFF_PREFIX + dateId);
  remove("local", KEEP_PREFIX + dateId);
  announceChange();
}

/** Drops expired or unreadable copies, so nothing lingers past a link's 7 days. */
export function forgetExpiredLinks(nowMs: number = Date.now()): void {
  let changed = false;
  for (const [kind, prefix] of [
    ["session", HANDOFF_PREFIX],
    ["local", KEEP_PREFIX],
  ] as const) {
    for (const key of keysWithPrefix(kind, prefix)) {
      if (parseStoredLink(read(kind, key), nowMs) === null) {
        remove(kind, key);
        changed = true;
      }
    }
  }
  if (changed) announceChange();
}

/** Forgets every stored link in this browser: on sign-out and account deletion. */
export function forgetAllLinks(): void {
  for (const key of keysWithPrefix("session", HANDOFF_PREFIX)) remove("session", key);
  for (const key of keysWithPrefix("local", KEEP_PREFIX)) remove("local", key);
  announceChange();
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

/**
 * This browser's live copy of the date's link: undefined while it can't be known yet (the server
 * render and hydration), then the link or null. Reading storage through useSyncExternalStore keeps
 * the server HTML and the first client render the same.
 */
export function useStoredLink(dateId: string): StoredLink | null | undefined {
  const raw = useSyncExternalStore(
    subscribe,
    () => readStoredLinkRaw(dateId),
    () => undefined,
  );
  return useMemo(() => (raw === undefined ? undefined : parseStoredLink(raw)), [raw]);
}
