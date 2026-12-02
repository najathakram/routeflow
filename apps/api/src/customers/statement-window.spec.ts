/**
 * W-1475 S0 (row 09): `resolveStatementWindow` turns a statement's days (as-of, or a period) into instants ONCE, on the
 * tenant's calendar, and refuses what a statement can never be with a 400 that carries a code (R1). Dummy dates only.
 */
import { BadRequestException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { resolveStatementWindow } from "./statement-window";

const CHICAGO = "America/Chicago";
// 2026-12-01T03:00Z is still 2026-11-30 (21:00) in Chicago: a UTC day would already be December.
const NOW = new Date("2026-12-01T03:00:00.000Z");

function refusal(fn: () => unknown): { code?: string; message?: string } {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(BadRequestException);
    return (e as BadRequestException).getResponse() as { code?: string; message?: string };
  }
  throw new Error("expected a 400");
}

describe("resolveStatementWindow: defaults on the tenant's day (R1, R2)", () => {
  it("no options is the open statement as of the tenant's today, ending at its local midnight", () => {
    expect(resolveStatementWindow(CHICAGO, {}, NOW)).toEqual({
      kind: "OPEN",
      today: "2026-11-30",
      asOf: "2026-11-30",
      end: new Date("2026-12-01T06:00:00.000Z"), // midnight CST after Nov 30
      current: true,
    });
  });

  it("ACTIVITY with no dates is this month to today; with only `to`, from the first of `to`'s month", () => {
    expect(resolveStatementWindow(CHICAGO, { kind: "ACTIVITY" }, NOW)).toEqual({
      kind: "ACTIVITY",
      today: "2026-11-30",
      from: "2026-11-01",
      to: "2026-11-30",
      start: new Date("2026-11-01T05:00:00.000Z"), // midnight CDT: DST ended on Nov 1 at 02:00
      end: new Date("2026-12-01T06:00:00.000Z"),
      current: true,
    });
    expect(
      resolveStatementWindow(CHICAGO, { kind: "ACTIVITY", to: "2026-10-15" }, NOW),
    ).toMatchObject({
      from: "2026-10-01",
      to: "2026-10-15",
      current: false,
    });
  });

  it("a past as-of day ends before now, so the builder must read the past (current: false)", () => {
    expect(resolveStatementWindow(CHICAGO, { asOf: "2026-10-31" }, NOW)).toEqual({
      kind: "OPEN",
      today: "2026-11-30",
      asOf: "2026-10-31",
      end: new Date("2026-11-01T05:00:00.000Z"),
      current: false,
    });
  });

  it("a null zone is UTC", () => {
    expect(resolveStatementWindow(null, {}, NOW)).toMatchObject({
      today: "2026-12-01",
      asOf: "2026-12-01",
      end: new Date("2026-12-02T00:00:00.000Z"),
    });
  });
});

describe("T1: the window is half-open on local midnights, DST-safe", () => {
  it("March 2026 in Chicago (DST starts 03-08): 03-31 23:30 local is in, 04-01 00:10 local is out, 03-01 00:00 local is in", () => {
    const w = resolveStatementWindow(
      CHICAGO,
      { kind: "ACTIVITY", from: "2026-03-01", to: "2026-03-31" },
      new Date("2026-04-15T12:00:00.000Z"),
    );
    if (w.kind !== "ACTIVITY") throw new Error("expected ACTIVITY");
    const inside = (iso: string) => {
      const t = new Date(iso).getTime();
      return t >= w.start.getTime() && t < w.end.getTime();
    };
    expect(w.start).toEqual(new Date("2026-03-01T06:00:00.000Z")); // CST, UTC-6
    expect(w.end).toEqual(new Date("2026-04-01T05:00:00.000Z")); // CDT, UTC-5
    expect(inside("2026-04-01T04:30:00.000Z")).toBe(true); // 03-31 23:30 CDT
    expect(inside("2026-04-01T05:10:00.000Z")).toBe(false); // 04-01 00:10 CDT
    expect(inside("2026-03-01T06:00:00.000Z")).toBe(true); // 03-01 00:00 CST
    expect(inside("2026-03-01T05:59:00.000Z")).toBe(false); // 02-28 23:59 CST
  });
});

describe("R1: what a statement can never be is a 400 with a code", () => {
  it("STATEMENT_DATE_AFTER_TODAY: an as-of or a `to` after the tenant's today (Chicago's 11-30, though UTC is 12-01)", () => {
    expect(refusal(() => resolveStatementWindow(CHICAGO, { asOf: "2026-12-01" }, NOW)).code).toBe(
      API_ERROR_CODES.STATEMENT_DATE_AFTER_TODAY,
    );
    expect(
      refusal(() =>
        resolveStatementWindow(
          CHICAGO,
          { kind: "ACTIVITY", from: "2026-11-01", to: "2026-12-01" },
          NOW,
        ),
      ).code,
    ).toBe(API_ERROR_CODES.STATEMENT_DATE_AFTER_TODAY);
  });

  it("STATEMENT_RANGE_INVERTED: `from` after `to`", () => {
    expect(
      refusal(() =>
        resolveStatementWindow(
          CHICAGO,
          { kind: "ACTIVITY", from: "2026-10-02", to: "2026-10-01" },
          NOW,
        ),
      ).code,
    ).toBe(API_ERROR_CODES.STATEMENT_RANGE_INVERTED);
  });

  it("STATEMENT_RANGE_TOO_LONG: 14 months is refused, 13 whole months is the longest allowed", () => {
    const activity = (from: string, to: string) => () =>
      resolveStatementWindow(CHICAGO, { kind: "ACTIVITY", from, to }, NOW);
    expect(refusal(activity("2025-10-01", "2026-11-30")).code).toBe(
      API_ERROR_CODES.STATEMENT_RANGE_TOO_LONG,
    );
    expect(activity("2025-11-01", "2026-11-30")()).toMatchObject({ from: "2025-11-01" });
    expect(refusal(activity("2025-10-31", "2026-11-30")).code).toBe(
      API_ERROR_CODES.STATEMENT_RANGE_TOO_LONG,
    );
    // a period ending on the 30th of a 31-day month: the 13-month edge never lands on a day February lacks
    expect(activity("2025-03-01", "2026-03-30")()).toMatchObject({ from: "2025-03-01" });
    expect(refusal(activity("2025-02-28", "2026-03-30")).code).toBe(
      API_ERROR_CODES.STATEMENT_RANGE_TOO_LONG,
    );
    // the edge lands on the LAST day of a 30-day month: that day itself is allowed, the day before is not
    expect(activity("2025-04-30", "2026-05-29")()).toMatchObject({ from: "2025-04-30" });
    expect(refusal(activity("2025-04-29", "2026-05-29")).code).toBe(
      API_ERROR_CODES.STATEMENT_RANGE_TOO_LONG,
    );
  });

  // SA-C words (7291705132, 7301868614; folded into S4a per 7309526455): each refusal says what to fix, with no raw
  // date in the text; `today` and `maxMonths` stay in the payload.
  it("SA-C words: an as-of after today, a period ending after today, an inverted period, a period too long", () => {
    const asOf = refusal(() => resolveStatementWindow(CHICAGO, { asOf: "2026-12-01" }, NOW));
    expect(asOf).toMatchObject({ message: "The date can't be after today.", today: "2026-11-30" });
    const periodEnd = refusal(() =>
      resolveStatementWindow(
        CHICAGO,
        { kind: "ACTIVITY", from: "2026-11-01", to: "2026-12-01" },
        NOW,
      ),
    );
    expect(periodEnd).toMatchObject({
      message: "The end date can't be after today.",
      today: "2026-11-30",
    });
    expect(
      refusal(() =>
        resolveStatementWindow(
          CHICAGO,
          { kind: "ACTIVITY", from: "2026-10-02", to: "2026-10-01" },
          NOW,
        ),
      ).message,
    ).toBe("The start date must be on or before the end date.");
    expect(
      refusal(() =>
        resolveStatementWindow(
          CHICAGO,
          { kind: "ACTIVITY", from: "2025-10-01", to: "2026-11-30" },
          NOW,
        ),
      ),
    ).toMatchObject({ message: "Choose a period of 13 months or less.", maxMonths: 13 });
  });

  it("STATEMENT_OPTION_MISMATCH: a period on an open statement, an as-of on an activity statement", () => {
    expect(refusal(() => resolveStatementWindow(CHICAGO, { from: "2026-10-01" }, NOW)).code).toBe(
      API_ERROR_CODES.STATEMENT_OPTION_MISMATCH,
    );
    expect(
      refusal(() => resolveStatementWindow(CHICAGO, { kind: "OPEN", to: "2026-10-31" }, NOW)).code,
    ).toBe(API_ERROR_CODES.STATEMENT_OPTION_MISMATCH);
    expect(
      refusal(() => resolveStatementWindow(CHICAGO, { kind: "ACTIVITY", asOf: "2026-10-31" }, NOW))
        .code,
    ).toBe(API_ERROR_CODES.STATEMENT_OPTION_MISMATCH);
  });

  it("a day that does not exist or is not YYYY-MM-DD, and an unknown kind, are 400s before any instant is made", () => {
    expect(
      refusal(() => resolveStatementWindow(CHICAGO, { asOf: "2026-02-30" }, NOW)).message,
    ).toMatch(/asOf/);
    expect(
      refusal(() => resolveStatementWindow(CHICAGO, { asOf: "2026-2-3" }, NOW)).message,
    ).toMatch(/asOf/);
    expect(
      refusal(() => resolveStatementWindow(CHICAGO, { kind: "MONTH" as never }, NOW)).message,
    ).toMatch(/kind/);
  });
});
