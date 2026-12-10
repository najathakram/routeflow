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

  it("QUARTERLY: last evening of Q1 (UTC already Q2) is Q4 of the prior year", () => {
    expect(lastCompletedPeriod("QUARTERLY", "2026-03-31")).toEqual({ year: 2025, index: 4 });
  });

  it("QUARTERLY: last evening of Q4 (UTC already next Q1) is Q3", () => {
    expect(lastCompletedPeriod("QUARTERLY", "2026-12-31")).toEqual({ year: 2026, index: 3 });
  });

  it("ANNUAL: last evening of the year (UTC already next year) is the year before", () => {
    expect(lastCompletedPeriod("ANNUAL", "2026-12-31")).toEqual({ year: 2025, index: 1 });
  });
});
