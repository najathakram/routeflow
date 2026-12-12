import { lastCompletedPeriod } from "./regulated-format";

/**
 * W-1904: the last completed filing period is judged on the business's own day (YYYY-MM-DD), never the
 * UTC or browser clock. The system clock is pinned to a UTC instant that disagrees with every day below.
 */
describe("lastCompletedPeriod on the business day (W-1904)", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2027-01-01T03:00:00Z")); // UTC: Jan 2027, Q1, 2027
  });
  afterEach(() => jest.useRealTimers());

  it("MONTHLY: last evening of December (UTC already January) is November", () => {
    expect(lastCompletedPeriod("MONTHLY", "2026-12-31")).toEqual({ year: 2026, index: 11 });
  });

  it("MONTHLY: January rolls back to December of the prior year", () => {
    expect(lastCompletedPeriod("MONTHLY", "2027-01-01")).toEqual({ year: 2026, index: 12 });
  });

  it("QUARTERLY: a day in Q1 of the year before the clock's is Q4 of the year before that", () => {
    expect(lastCompletedPeriod("QUARTERLY", "2026-03-31")).toEqual({ year: 2025, index: 4 });
  });

  it("QUARTERLY: last evening of Q4 (UTC already next Q1) is Q3", () => {
    expect(lastCompletedPeriod("QUARTERLY", "2026-12-31")).toEqual({ year: 2026, index: 3 });
  });

  it("ANNUAL: last evening of the year (UTC already next year) is the year before", () => {
    expect(lastCompletedPeriod("ANNUAL", "2026-12-31")).toEqual({ year: 2025, index: 1 });
  });
});

/**
 * The other direction: a business east of UTC just after its own midnight. Its day is already in the new
 * period while UTC is still in the old one, so a clock read would prepare a period one too old.
 */
describe("lastCompletedPeriod when the business day is ahead of UTC (W-1904)", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-12-31T20:00:00Z")); // UTC: Dec 2026, Q4, 2026
  });
  afterEach(() => jest.useRealTimers());

  it("MONTHLY: the first morning of January is December of the year just ended", () => {
    expect(lastCompletedPeriod("MONTHLY", "2027-01-01")).toEqual({ year: 2026, index: 12 });
  });

  it("QUARTERLY: the first morning of Q1 is Q4 of the year just ended", () => {
    expect(lastCompletedPeriod("QUARTERLY", "2027-01-01")).toEqual({ year: 2026, index: 4 });
  });

  it("ANNUAL: the first morning of the year is the year just ended", () => {
    expect(lastCompletedPeriod("ANNUAL", "2027-01-01")).toEqual({ year: 2026, index: 1 });
  });
});
