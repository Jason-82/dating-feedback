import { describe, expect, it } from "vitest";
import { countOf, dayOfInstant, formatDay, formatMonthDay, formatPercent, formatPeriod, formatWeekday } from "@/app/(app)/dates/_lib/format";
import { parseStoredLink } from "@/app/(app)/dates/_lib/link-storage";
import { isDayBetween, outcomeOptions } from "@/app/(app)/dates/_lib/outcomes";
import { nextReportLine } from "@/lib/copy";

/** The requester pages' client-safe helpers: what the outcome pickers offer, day formatting, the stored link. */

describe("outcome pickers", () => {
  it("offer the endings only while the outcome is yes or already an ending, and never an empty choice", () => {
    const always = ["yes", "no", "waiting", "not_asked"];
    for (const current of [null, "no", "waiting", "not_asked"] as const) expect(outcomeOptions(current)).toEqual(always);
    for (const current of ["yes", "ended", "i_ended"] as const) expect(outcomeOptions(current)).toEqual([...always, "ended", "i_ended"]);
  });

  it("check days against both ends, inclusive, and refuse impossible days", () => {
    expect(isDayBetween("2026-11-21", "2026-11-21", "2026-11-28")).toBe(true);
    expect(isDayBetween("2026-11-28", "2026-11-21", "2026-11-28")).toBe(true);
    expect(isDayBetween("2026-11-20", "2026-11-21", "2026-11-28")).toBe(false);
    expect(isDayBetween("2026-11-29", "2026-11-21", "2026-11-28")).toBe(false);
    expect(isDayBetween("2026-02-30", "2026-01-01", "2026-12-31")).toBe(false);
    expect(isDayBetween("", "2026-01-01", "2026-12-31")).toBe(false);
  });
});

describe("day formatting", () => {
  it("shows calendar days as the day they name, with the year only outside today's year", () => {
    expect(formatDay("2026-11-21", "2026-11-28")).toBe("Nov 21");
    expect(formatDay("2025-12-30", "2026-11-28")).toBe("Dec 30, 2025");
    expect(formatMonthDay("2026-12-01", "2026-11-28")).toBe("December 1");
    expect(formatWeekday("2026-12-03")).toBe("Thursday, December 3");
    expect(formatPeriod("2026-12", "2026-12-02")).toBe("December");
    expect(formatPeriod("2025-12", "2026-12-02")).toBe("December 2025");
    expect(nextReportLine(formatMonthDay("2026-12-01", "2026-11-28"))).toBe(
      "Your next report comes on December 1 if enough people have answered by then.",
    );
  });

  it("turns an instant into the requester's own day, and falls back to UTC for an unknown zone", () => {
    const expiresAt = "2026-12-05T00:52:00.000Z";
    expect(dayOfInstant(expiresAt, "America/Chicago")).toBe("2026-12-04");
    expect(dayOfInstant(expiresAt, "Europe/Berlin")).toBe("2026-12-05");
    expect(dayOfInstant(expiresAt, "Not/AZone")).toBe("2026-12-05");
  });

  it("rounds percentages and counts plainly", () => {
    expect(formatPercent(3 / 8)).toBe("38%");
    expect(formatPercent(2 / 3)).toBe("67%");
    expect(countOf(1, "response")).toBe("1 response");
    expect(countOf(4, "response")).toBe("4 responses");
  });
});

describe("this browser's copy of a link", () => {
  const now = Date.parse("2026-11-28T12:00:00.000Z");
  const live = { url: "http://localhost:3000/r/abcdefghijklmnopqrstuv", expiresAt: "2026-12-05T12:00:00.000Z", context: "single_date" };

  it("reads a live copy and keeps only the URL, the expiry and the context", () => {
    expect(parseStoredLink(JSON.stringify({ ...live, label: "Sam", extra: 1 }), now)).toEqual(live);
    expect(parseStoredLink(JSON.stringify({ ...live, context: "ended_after_dates" }), now)?.context).toBe("ended_after_dates");
    expect(parseStoredLink(JSON.stringify({ ...live, context: "anything" }), now)?.context).toBe("single_date");
  });

  it("treats an expired, malformed or non-web value as not stored", () => {
    for (const raw of [
      null,
      "",
      "not json",
      JSON.stringify({ ...live, expiresAt: "2026-11-28T12:00:00.000Z" }),
      JSON.stringify({ ...live, expiresAt: "soon" }),
      JSON.stringify({ ...live, url: "javascript:alert(1)" }),
      JSON.stringify({ expiresAt: live.expiresAt }),
    ]) {
      expect(parseStoredLink(raw, now), String(raw)).toBeNull();
    }
  });
});
