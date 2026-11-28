import { describe, expect, it } from "vitest";
import { FakeClock } from "@/server/clock";
import { dayIn, effectiveTimeZone, formatDayLabel, isCalendarDay, today } from "@/server/dates/today";

describe("the requester's days", () => {
  it("turns over at midnight in the requester's zone, not the server's", () => {
    // 23:59:59 PST on Nov 26 is already Nov 27 in UTC.
    expect(dayIn(new Date("2026-11-27T07:59:59.999Z"), "America/Los_Angeles")).toBe("2026-11-26");
    expect(dayIn(new Date("2026-11-27T08:00:00.000Z"), "America/Los_Angeles")).toBe("2026-11-27");
    expect(dayIn(new Date("2026-11-27T07:59:59.999Z"), "UTC")).toBe("2026-11-27");
  });

  it("follows daylight saving time", () => {
    // Clocks in Los Angeles go forward at 02:00 on Mar 8, 2026: midnight that day is still PST (UTC-8).
    expect(dayIn(new Date("2026-03-08T07:59:59.999Z"), "America/Los_Angeles")).toBe("2026-03-07");
    expect(dayIn(new Date("2026-03-08T08:00:00.000Z"), "America/Los_Angeles")).toBe("2026-03-08");
    // ...and midnight on Mar 9 is PDT (UTC-7).
    expect(dayIn(new Date("2026-03-09T06:59:59.999Z"), "America/Los_Angeles")).toBe("2026-03-08");
    expect(dayIn(new Date("2026-03-09T07:00:00.000Z"), "America/Los_Angeles")).toBe("2026-03-09");
  });

  it("handles the zones furthest from UTC", () => {
    expect(dayIn(new Date("2026-11-27T10:00:00.000Z"), "Pacific/Kiritimati")).toBe("2026-11-28");
    expect(dayIn(new Date("2026-11-27T11:59:59.999Z"), "Etc/GMT+12")).toBe("2026-11-26");
  });

  it("counts an unknown, empty or missing zone as UTC", () => {
    const late = new Date("2026-11-27T23:30:00.000Z");
    for (const zone of ["Not/AZone", "", null, undefined]) {
      expect(dayIn(late, zone)).toBe("2026-11-27");
      expect(effectiveTimeZone(zone)).toBe("UTC");
    }
    expect(effectiveTimeZone("America/Los_Angeles")).toBe("America/Los_Angeles");
  });

  it("today() reads the injected clock", () => {
    const clock = new FakeClock("2026-11-27T07:30:00.000Z");
    expect(today({ clock }, { timeZone: "America/Los_Angeles" })).toBe("2026-11-26");
    expect(today({ clock }, { timeZone: "UTC" })).toBe("2026-11-27");
    clock.set("2026-11-27T08:30:00.000Z");
    expect(today({ clock }, { timeZone: "America/Los_Angeles" })).toBe("2026-11-27");
  });
});

describe("calendar day helpers", () => {
  it("accepts only real days written YYYY-MM-DD", () => {
    expect(isCalendarDay("2026-11-27")).toBe(true);
    expect(isCalendarDay("2028-02-29")).toBe(true);
    expect(isCalendarDay("2026-02-29")).toBe(false);
    expect(isCalendarDay("2026-02-30")).toBe(false);
    expect(isCalendarDay("2026-13-01")).toBe(false);
    expect(isCalendarDay("2026-1-5")).toBe(false);
    expect(isCalendarDay("2026-11-27T00:00:00Z")).toBe(false);
    expect(isCalendarDay(20261127)).toBe(false);
    expect(isCalendarDay(null)).toBe(false);
  });

  it("names a day the way emails do", () => {
    expect(formatDayLabel("2026-11-21")).toBe("Nov 21");
    expect(formatDayLabel("2026-01-05")).toBe("Jan 5");
    expect(formatDayLabel("2025-12-31")).toBe("Dec 31");
  });
});
