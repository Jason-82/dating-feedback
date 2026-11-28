import { useSyncExternalStore } from "react";

/**
 * Copy and share for the link-ready screen. Client-only: import it from Client Components.
 */

/**
 * Copies text to the clipboard. The async Clipboard API needs a secure context and permission, so
 * when it's missing or refused this falls back to selecting a hidden text area and copying that.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back below.
  }
  return copyBySelection(text);
}

function copyBySelection(text: string): boolean {
  const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const area = document.createElement("textarea");
  try {
    area.value = text;
    area.setAttribute("readonly", "");
    area.setAttribute("aria-hidden", "true");
    area.className = "pointer-events-none fixed left-0 top-0 h-px w-px opacity-0";
    document.body.appendChild(area);
    area.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
    previouslyFocused?.focus();
  }
}

const noSubscription = () => () => {};

/** Whether this browser offers the native share sheet. False during the server render and hydration. */
export function useCanShare(): boolean {
  return useSyncExternalStore(
    noSubscription,
    () => typeof navigator !== "undefined" && typeof navigator.share === "function",
    () => false,
  );
}

/** Opens the native share sheet. Resolves false if it's unavailable or fails; a cancel isn't a failure. */
export async function shareText(data: { text?: string; url?: string }): Promise<boolean> {
  try {
    await navigator.share(data);
    return true;
  } catch (error) {
    return error instanceof DOMException && error.name === "AbortError";
  }
}
