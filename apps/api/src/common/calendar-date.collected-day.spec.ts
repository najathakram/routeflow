/**
 * W-1475 S1 ruling (c): `collectedDayOf`, the day a payment was collected (`settledAt ?? paidAt`). A typed day is stored
 * as its UTC-midnight stamp and keeps its literal date; any other value is an instant on the tenant-local day. The SQL
 * twin's agreement is proved on Postgres in receivables-at.db.spec.ts; this spec pins the TS rule on its own.
 */
import { collectedDayOf } from "./calendar-date";

const CHI = "America/Chicago";

describe("collectedDayOf (W-1475 S1 ruling c)", () => {
  it("an exact T00:00:00.000Z value is a typed day: it keeps its literal date in any zone", () => {
    expect(collectedDayOf(new Date("2026-11-01T00:00:00.000Z"), CHI)).toBe("2026-11-01");
    expect(collectedDayOf(new Date("2026-10-31T00:00:00.000Z"), CHI)).toBe("2026-10-31");
    expect(collectedDayOf(new Date("2026-11-01T00:00:00.000Z"), "Asia/Tokyo")).toBe("2026-11-01");
    expect(collectedDayOf(new Date("2026-11-01T00:00:00.000Z"), null)).toBe("2026-11-01");
  });

  it("any other value is an instant on the tenant-local day (Chicago 10-31, CDT)", () => {
    expect(collectedDayOf(new Date("2026-11-01T00:00:00.001Z"), CHI)).toBe("2026-10-31");
    expect(collectedDayOf(new Date("2026-11-01T00:30:00.000Z"), CHI)).toBe("2026-10-31");
    expect(collectedDayOf(new Date("2026-11-01T04:30:00.000Z"), CHI)).toBe("2026-10-31"); // 23:30 CDT
    expect(collectedDayOf(new Date("2026-11-01T05:00:00.000Z"), CHI)).toBe("2026-11-01"); // local midnight
  });

  it("the DST day: Chicago's 11-01 runs 25 hours, from 05:00Z to 06:00Z the next morning", () => {
    expect(collectedDayOf(new Date("2026-11-01T06:30:00.000Z"), CHI)).toBe("2026-11-01"); // 01:30 CDT
    expect(collectedDayOf(new Date("2026-11-01T07:30:00.000Z"), CHI)).toBe("2026-11-01"); // 01:30 CST
    expect(collectedDayOf(new Date("2026-11-02T05:30:00.000Z"), CHI)).toBe("2026-11-01"); // 23:30 CST
    expect(collectedDayOf(new Date("2026-11-02T06:00:00.000Z"), CHI)).toBe("2026-11-02");
  });

  it("refuses a value that is not a valid Date", () => {
    expect(() => collectedDayOf(new Date("nope"), CHI)).toThrow(RangeError);
    expect(() => collectedDayOf("2026-11-01" as unknown as Date, CHI)).toThrow(RangeError);
  });
});
