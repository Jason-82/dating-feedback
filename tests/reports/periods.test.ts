import { describe, expect, it } from "vitest";
import { nextReleaseInstant, releaseInstant } from "@/server/reports/periods";

describe("report periods", () => {
  it("puts each period's release at 15:00 UTC on its 1st", () => {
    expect(releaseInstant("2026-12")).toEqual(new Date("2026-12-01T15:00:00.000Z"));
    expect(releaseInstant("2027-01")).toEqual(new Date("2027-01-01T15:00:00.000Z"));
  });

  describe("the next release instant", () => {
    const cases: [string, string][] = [
      ["2026-11-02T00:00:00.000Z", "2026-12-01T15:00:00.000Z"],
      ["2026-11-30T23:59:59.999Z", "2026-12-01T15:00:00.000Z"],
      // On the 1st itself: that day's release until its instant, the next month's from it.
      ["2026-12-01T00:00:00.000Z", "2026-12-01T15:00:00.000Z"],
      ["2026-12-01T14:59:59.999Z", "2026-12-01T15:00:00.000Z"],
      ["2026-12-01T15:00:00.000Z", "2027-01-01T15:00:00.000Z"],
      ["2026-12-31T23:59:59.999Z", "2027-01-01T15:00:00.000Z"],
    ];

    it.each(cases)("at %s is %s", (at, next) => {
      expect(nextReleaseInstant(new Date(at))).toEqual(new Date(next));
    });
  });
});
