import { daysLateOn, signedDaysAfter } from "./calendar-date";

describe("signedDaysAfter (W-1489)", () => {
  const due = (d: string) => new Date(`${d}T00:00:00.000Z`);
  it("is negative before the due day, 0 on it, positive after", () => {
    expect(signedDaysAfter("2026-09-16", due("2026-09-19"))).toBe(-3);
    expect(signedDaysAfter("2026-09-16", due("2026-09-16"))).toBe(0);
    expect(signedDaysAfter("2026-09-16", due("2026-09-15"))).toBe(1);
    expect(signedDaysAfter("2026-09-16", due("2026-09-09"))).toBe(7);
  });
  it("is null with no due date, and daysLateOn is the same count clamped at 0", () => {
    expect(signedDaysAfter("2026-09-16", null)).toBeNull();
    expect(daysLateOn("2026-09-16", due("2026-09-19"))).toBe(0);
    expect(daysLateOn("2026-09-16", due("2026-09-09"))).toBe(7);
  });
});
