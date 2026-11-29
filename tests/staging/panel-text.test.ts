import { describe, expect, it } from "vitest";
import { consoleReturnPath } from "@/app/staff/_components/return-path";
import { describeRun } from "@/app/staff/test/_components/describe";
import type { TestJobsRun } from "@/lib/contracts";

/**
 * The test panel's words for a run of due work (after "Run background jobs now" and after every
 * jump), and where the console's "Sign in again" goes back to.
 */

const NOTHING: TestJobsRun = { scheduled: 0, claimed: 0, done: 0, retried: 0, failed: 0, deferred: 0, releases: [], extractionsPending: 0 };

describe("the test panel's run summary", () => {
  it("counts every job, a lost claim included, so the numbers add up", () => {
    expect(describeRun(NOTHING)).toEqual(["Nothing was due."]);
    expect(describeRun({ ...NOTHING, scheduled: 1, claimed: 2, done: 2 })).toEqual([
      "Ran 2 jobs: 2 done, 0 to retry, 0 failed, 0 waiting for the next hour (1 periodic job scheduled).",
    ]);
    // A reset in another tab deleted the running job's row: it was claimed, and ended elsewhere.
    expect(describeRun({ ...NOTHING, claimed: 1 })).toEqual([
      "Ran 1 job: 0 done, 0 to retry, 0 failed, 0 waiting for the next hour, 1 taken over by another run or a reset (0 periodic jobs scheduled).",
    ]);
  });

  it("says whether each release that ran put out a report, and why answers wait", () => {
    const ran = { ...NOTHING, scheduled: 3, claimed: 3, done: 3 };
    expect(describeRun({ ...ran, releases: [{ period: "2027-01", released: 1, tooFew: 0, held: 0 }] })[1]).toBe("January report release: 1 released.");
    expect(describeRun({ ...ran, releases: [{ period: "2027-01", released: 0, tooFew: 1, held: 0 }] })[1]).toBe(
      "January report release: none released. 1 requester had too few answers for one, so theirs carry over to February: a report needs 3 people answering 3 different links.",
    );
    expect(describeRun({ ...ran, releases: [{ period: "2026-12", released: 2, tooFew: 0, held: 1 }] })[1]).toBe(
      "December report release: 2 released. 1 requester had enough, but every link that could feed the report was answered, so it waits for January. Leave one link unanswered.",
    );
    expect(describeRun({ ...ran, releases: [{ period: "2027-02", released: 0, tooFew: 0, held: 0 }] })[1]).toBe(
      "February report release: none released. No answers were ready: an answer counts once it was finished at least 7 days before the release.",
    );
  });

  it("names interviews still waiting for their themes, whose answers don't count yet", () => {
    const lines = describeRun({ ...NOTHING, scheduled: 1, claimed: 2, done: 1, retried: 1, extractionsPending: 1 });
    expect(lines.at(-1)).toBe(
      "Theme extraction is still to finish for 1 interview: its answers count toward a report only once it has finished, or failed for good.",
    );
    expect(describeRun({ ...NOTHING, extractionsPending: 2 }).at(-1)).toContain("for 2 interviews: their answers count");
  });
});

describe("the console page to go back to after signing in", () => {
  it("is only ever a plain path inside the console", () => {
    for (const path of ["/staff", "/staff/test", "/staff/cases/0b6f6d1e-2a4b-4c8e-9a1f-1c2d3e4f5a6b"]) expect(consoleReturnPath(path)).toBe(path);
    for (const bad of ["", "/", "/staffing", "/staff/", "/staff//evil.example", "//evil.example", "https://evil.example/staff", "/staff/../login", "/staff/test?x=1", "/staff\\evil", "/dashboard", null, 7, ["/staff/test"]]) {
      expect(consoleReturnPath(bad), String(bad)).toBeNull();
    }
  });
});
