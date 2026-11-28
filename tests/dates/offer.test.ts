import { describe, expect, it } from "vitest";
import { DATE_OUTCOMES, type DateOutcome } from "@/lib/domain";
import { allowedTemplates, computeLinkOffer, displayOutcome, isNoReply, noReplyOn, type OutcomeState } from "@/server/dates/offer";

const TODAY = "2026-11-27";

const NO_OFFER = { available: false, reason: null, availableOn: null, suggestedTemplateId: null };

function waiting(askedOn: string): OutcomeState {
  return { outcome: "waiting", askedOn };
}

describe("the no-reply rule", () => {
  it("counts a waiting date as no reply from the 7th day after the ask", () => {
    expect(noReplyOn("2026-11-20")).toBe("2026-11-27");
    expect(isNoReply(waiting("2026-11-21"), TODAY)).toBe(false);
    expect(isNoReply(waiting("2026-11-20"), TODAY)).toBe(true);
    expect(isNoReply(waiting("2026-10-01"), TODAY)).toBe(true);
    expect(noReplyOn("2026-12-28")).toBe("2027-01-04");
  });

  it("only ever applies to a waiting date", () => {
    for (const outcome of DATE_OUTCOMES.filter((o) => o !== "waiting")) {
      expect(isNoReply({ outcome, askedOn: "2026-01-01" }, TODAY)).toBe(false);
    }
    expect(isNoReply({ outcome: null, askedOn: "2026-01-01" }, TODAY)).toBe(false);
    expect(isNoReply({ outcome: "waiting", askedOn: null }, TODAY)).toBe(false);
  });

  it("shows waiting as no_reply once the wait has passed, and every other outcome as stored", () => {
    expect(displayOutcome(waiting("2026-11-21"), TODAY)).toBe("waiting");
    expect(displayOutcome(waiting("2026-11-20"), TODAY)).toBe("no_reply");
    for (const outcome of ["yes", "no", "ended", "not_asked"] as const) {
      expect(displayOutcome({ outcome, askedOn: "2026-01-01" }, TODAY)).toBe(outcome);
    }
    expect(displayOutcome({ outcome: null, askedOn: null }, TODAY)).toBeNull();
  });
});

describe("computeLinkOffer", () => {
  it("offers a link right away after a no", () => {
    expect(computeLinkOffer({ outcome: "no", askedOn: null }, TODAY, false)).toEqual({
      available: true,
      reason: "outcome_no",
      availableOn: null,
      suggestedTemplateId: "after_no",
    });
  });

  it("offers a link right away after an ending", () => {
    expect(computeLinkOffer({ outcome: "ended", askedOn: null }, TODAY, false)).toEqual({
      available: true,
      reason: "outcome_ended",
      availableOn: null,
      suggestedTemplateId: "after_ended",
    });
  });

  it("says when a waiting date's offer opens, and opens it on that day", () => {
    expect(computeLinkOffer(waiting("2026-11-21"), TODAY, false)).toEqual({
      available: false,
      reason: null,
      availableOn: "2026-11-28",
      suggestedTemplateId: "after_silence",
    });
    expect(computeLinkOffer(waiting("2026-11-27"), TODAY, false).availableOn).toBe("2026-12-04");
    expect(computeLinkOffer(waiting("2026-11-20"), TODAY, false)).toEqual({
      available: true,
      reason: "no_reply",
      availableOn: null,
      suggestedTemplateId: "after_silence",
    });
  });

  it("never lapses once open", () => {
    expect(computeLinkOffer(waiting("2026-11-20"), "2027-11-27", false).available).toBe(true);
    expect(computeLinkOffer({ outcome: "no", askedOn: null }, "2027-11-27", false).available).toBe(true);
    expect(computeLinkOffer({ outcome: "ended", askedOn: "2025-12-01" }, "2027-11-27", false).available).toBe(true);
  });

  it("offers nothing after a yes, an \"I didn't ask\" or before an outcome is logged", () => {
    expect(computeLinkOffer({ outcome: "yes", askedOn: "2026-01-01" }, TODAY, false)).toEqual(NO_OFFER);
    expect(computeLinkOffer({ outcome: "not_asked", askedOn: null }, TODAY, false)).toEqual(NO_OFFER);
    expect(computeLinkOffer({ outcome: null, askedOn: null }, TODAY, false)).toEqual(NO_OFFER);
    expect(computeLinkOffer({ outcome: "waiting", askedOn: null }, TODAY, false)).toEqual(NO_OFFER);
  });

  it("offers nothing once the date has a link, whatever the outcome", () => {
    const outcomes: (DateOutcome | null)[] = [...DATE_OUTCOMES, null];
    for (const outcome of outcomes) {
      expect(computeLinkOffer({ outcome, askedOn: "2026-01-01" }, TODAY, true)).toEqual(NO_OFFER);
    }
  });
});

describe("allowedTemplates", () => {
  it("allows the suggested message or link only, and for an ending also the after-a-no message", () => {
    const offer = (state: OutcomeState) => computeLinkOffer(state, TODAY, false);
    expect(allowedTemplates(offer({ outcome: "no", askedOn: null }))).toEqual(["after_no", "link_only"]);
    expect(allowedTemplates(offer(waiting("2026-11-01")))).toEqual(["after_silence", "link_only"]);
    expect([...allowedTemplates(offer({ outcome: "ended", askedOn: null }))].sort()).toEqual(
      ["after_ended", "after_no", "link_only"].sort(),
    );
  });

  it("allows nothing while the offer is closed", () => {
    expect(allowedTemplates(computeLinkOffer(waiting("2026-11-26"), TODAY, false))).toEqual([]);
    expect(allowedTemplates(computeLinkOffer({ outcome: "yes", askedOn: null }, TODAY, false))).toEqual([]);
    expect(allowedTemplates(computeLinkOffer({ outcome: "no", askedOn: null }, TODAY, true))).toEqual([]);
  });
});
