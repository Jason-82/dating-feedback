"use client";

import { useEffect, useEffectEvent, useState } from "react";

export interface PollState<T> {
  /** The latest answer, or null before the first. */
  data: T | null;
  /** The last poll's error, cleared by the next success. */
  error: unknown;
}

/**
 * Calls `fetcher` every `intervalMs` while `active`, one call at a time (the next waits for the last
 * to finish), and skips a beat while the tab is hidden. Polls only after the first interval: the page
 * came with fresh data. Meant for the content-free status routes, which write no access log.
 */
export function usePoll<T>(fetcher: () => Promise<T>, intervalMs: number, active: boolean): PollState<T> {
  const [state, setState] = useState<PollState<T>>({ data: null, error: null });
  const poll = useEffectEvent(async () => {
    try {
      const data = await fetcher();
      setState({ data, error: null });
    } catch (error) {
      setState((previous) => ({ data: previous.data, error }));
    }
  });

  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (document.visibilityState !== "hidden") await poll();
      if (!stopped) timer = setTimeout(() => void tick(), intervalMs);
    };
    timer = setTimeout(() => void tick(), intervalMs);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [active, intervalMs]);

  return state;
}
