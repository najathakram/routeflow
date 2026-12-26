import { liveTrialEnd, trialCharge } from "./trial-first-charge";

const at = (iso: string) => new Date(iso);
const CHICAGO = "America/Chicago";

describe("trialCharge (W-2917 P3): the first charge of a card added during the trial", () => {
  it.each([
    // [what, trial end, zone, card added, first charge, month paid today]
    ["20 days left", "2027-01-12T18:00Z", CHICAGO, "2026-12-23T18:00Z", "2027-02-01", null],
    [
      "ends Dec 31, card Dec 27",
      "2026-12-31T21:26Z",
      CHICAGO,
      "2026-12-27T15:00Z",
      "2027-01-01",
      null,
    ],
    [
      "ends Jan 1, card Dec 27",
      "2027-01-01T22:53Z",
      CHICAGO,
      "2026-12-27T15:00Z",
      "2027-01-01",
      null,
    ],
    [
      "ends Dec 31, the last minute",
      "2026-12-31T21:26Z",
      CHICAGO,
      "2026-12-29T12:00Z",
      "2027-01-01",
      null,
    ],
    [
      "ends Dec 31, a second later",
      "2026-12-31T21:26Z",
      CHICAGO,
      "2026-12-29T12:00:01Z",
      "2027-02-01",
      "January 2027",
    ],
    [
      "ends Jan 1, a second later",
      "2027-01-01T22:53Z",
      CHICAGO,
      "2026-12-29T12:00:01Z",
      "2027-02-01",
      "January 2027",
    ],
    [
      "ends Dec 31, card Dec 30",
      "2026-12-31T21:26Z",
      CHICAGO,
      "2026-12-30T15:00Z",
      "2027-02-01",
      "January 2027",
    ],
    [
      "ends Jan 1, card that afternoon",
      "2027-01-01T22:53Z",
      CHICAGO,
      "2027-01-01T20:00Z",
      "2027-02-01",
      "January 2027",
    ],
    ["ends Jan 2", "2027-01-02T18:00Z", CHICAGO, "2026-12-27T15:00Z", "2027-02-01", null],
    // the 1st is the business's own day, not UTC's
    [
      "Jan 1 in UTC, Dec 31 at home",
      "2027-01-01T05:00Z",
      CHICAGO,
      "2026-12-27T15:00Z",
      "2027-01-01",
      null,
    ],
    [
      "Jan 2 in UTC, Jan 1 at home",
      "2027-01-02T03:00Z",
      CHICAGO,
      "2026-12-27T15:00Z",
      "2027-01-01",
      null,
    ],
    [
      "Jan 2 in UTC, no zone set",
      "2027-01-02T03:00Z",
      "UTC",
      "2026-12-27T15:00Z",
      "2027-02-01",
      null,
    ],
  ])("%s", (_what, end, zone, now, first, monthDue) => {
    expect(trialCharge(at(end), zone, at(now))).toEqual({
      startsAt: at(`${first}T12:00:00.000Z`),
      monthDue,
    });
  });
});

describe("liveTrialEnd", () => {
  const now = at("2026-12-23T00:00Z");
  const end = at("2026-12-31T00:00Z");
  it("only a TRIAL whose end is ahead", () => {
    expect(liveTrialEnd({ status: "TRIAL", trialEndsAt: end }, now)).toBe(end);
    expect(liveTrialEnd({ status: "TRIAL", trialEndsAt: now }, now)).toBeNull();
    expect(liveTrialEnd({ status: "TRIAL", trialEndsAt: null }, now)).toBeNull();
    expect(liveTrialEnd({ status: "ACTIVE", trialEndsAt: end }, now)).toBeNull();
    expect(liveTrialEnd(null, now)).toBeNull();
  });
});
