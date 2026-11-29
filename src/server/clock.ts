/** All business logic reads time through a Clock so tests can control it. Never call `new Date()` in services. */
export interface Clock {
  now(): Date;
  /**
   * Real time, for a clock that runs apart from it: the test environment's clock (staging/clock.ts)
   * runs ahead by an offset. Read it through realNow() below. Other clocks are real time already.
   */
  realNow?(): Date;
  /**
   * Catches up with time kept outside this process: the test environment's clock (staging/clock.ts)
   * re-reads the offset any app instance may have moved. getAppContext() and the job loops call it
   * before each request, page or tick; other clocks have nothing to do. Call it outside transactions.
   */
  refresh?(): Promise<void>;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

/**
 * Real time, for what must hold against the host rather than the app's idea of now: a run's time
 * limits (the host stops it after its maxDuration) and job locks (a runner is working on the job).
 * A test-clock jump or reset never moves these. Whether something is due stays on clock.now().
 */
export function realNow(clock: Clock): Date {
  return clock.realNow?.() ?? clock.now();
}

/** A clock tests can set and advance. */
export class FakeClock implements Clock {
  private current: Date;

  constructor(start: Date | string = "2026-11-02T15:00:00.000Z") {
    this.current = new Date(start);
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  set(at: Date | string): void {
    this.current = new Date(at);
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }

  advanceDays(days: number): void {
    this.advance(days * DAY_MS);
  }
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

export function addMs(date: Date, ms: number): Date {
  return new Date(date.getTime() + ms);
}
