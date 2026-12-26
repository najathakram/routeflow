/**
 * W-3064: `collectedInPeriod` is the Prisma twin of `collectedDayOf(value, zone)` being inside the period, for EVERY value:
 * a real moment, or a typed day stored as exactly 00:00Z.
 */
import { settledInPeriodFilter } from "../invoices/settled-date-filter";
import { collectedDayOf, collectedInPeriod, startOfLocalDay, tenantPeriod } from "./calendar-date";
import { dateWhereMatches } from "./testing/date-where-match";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const stamp = (day: string) => Date.parse(`${day}T00:00:00.000Z`);

const ZONES = [
  "America/Chicago",
  "America/Havana", // changes its clock at midnight
  "Australia/Sydney",
  "Asia/Kolkata",
  "Pacific/Kiritimati", // +14
  "Pacific/Honolulu",
  "Etc/GMT+12", // -12
  "UTC",
  null,
];
const PERIODS: Array<[string, string]> = [
  ["2026-01-10", "2026-01-12"], // winter
  ["2026-07-10", "2026-07-10"], // summer, one day
  ["2026-03-07", "2026-03-09"], // Chicago and Havana spring forward
  ["2026-03-08", "2026-03-08"],
  ["2026-11-01", "2026-11-01"], // Chicago and Havana fall back
  ["2026-04-05", "2026-04-05"], // Sydney falls back
  ["2026-10-04", "2026-10-04"], // Sydney springs forward
  ["2026-10-01", "2026-10-31"],
  ["2026-12-31", "2027-01-01"],
];

/** Every half hour from two days before to three days after, plus 1 ms each side of every UTC and local midnight. */
function values(from: string, to: string, zone: string | null): Date[] {
  const out: number[] = [];
  for (let t = stamp(from) - 2 * DAY; t <= stamp(to) + 3 * DAY; t += HOUR / 2) out.push(t);
  for (let d = stamp(from) - 2 * DAY; d <= stamp(to) + 3 * DAY; d += DAY) {
    const local = startOfLocalDay(new Date(d).toISOString().slice(0, 10), zone).getTime();
    out.push(d - 1, d + 1, local - 1, local, local + 1);
  }
  return out.map((t) => new Date(t));
}

const inPeriod = (v: Date, zone: string | null, from?: string, to?: string) => {
  const day = collectedDayOf(v, zone);
  return (!from || day >= from) && (!to || day <= to);
};

describe("collectedInPeriod agrees with collectedDayOf", () => {
  it.each(ZONES)("%s", (zone) => {
    const wrong: string[] = [];
    for (const [from, to] of PERIODS) {
      const period = tenantPeriod({ fromDay: from, toDay: to }, zone);
      const where = { OR: collectedInPeriod("paidAt", period) };
      for (const v of values(from, to, zone))
        if (dateWhereMatches({ paidAt: v }, where) !== inPeriod(v, zone, from, to))
          wrong.push(`${from}..${to} ${v.toISOString()}`);
    }
    expect(wrong).toEqual([]);
  });

  it.each(ZONES)("%s: a lone from or to stays open on the other side", (zone) => {
    const from = "2026-03-08";
    const all = values(from, from, zone);
    const lower = startOfLocalDay(from, zone);
    const upper = startOfLocalDay("2026-03-09", zone);
    const sinceFrom = {
      OR: collectedInPeriod("paidAt", {
        days: { gte: new Date(stamp(from)) },
        instants: { gte: lower },
      }),
    };
    const upToTo = {
      OR: collectedInPeriod("paidAt", {
        days: { lt: new Date(stamp(from) + DAY) },
        instants: { lt: upper },
      }),
    };
    for (const v of all) {
      expect([v, dateWhereMatches({ paidAt: v }, sinceFrom)]).toEqual([v, inPeriod(v, zone, from)]);
      expect([v, dateWhereMatches({ paidAt: v }, upToTo)]).toEqual([
        v,
        inPeriod(v, zone, undefined, from),
      ]);
    }
  });

  it("a range that ends before it starts (a month not begun) is empty", () => {
    for (const zone of ZONES) {
      for (const toDay of ["2026-06-30", "2026-05-01"]) {
        const period = tenantPeriod({ fromDay: "2026-07-01", toDay }, zone);
        const where = { OR: collectedInPeriod("paidAt", period) };
        for (const v of values("2026-07-01", "2026-07-01", zone))
          expect(dateWhereMatches({ paidAt: v }, where)).toBe(false);
      }
    }
  });
});

describe("the dated rows the lead named", () => {
  const dayFilter = (zone: string, day: string) =>
    settledInPeriodFilter(tenantPeriod({ fromDay: day, toDay: day }, zone));
  const holds = (zone: string, day: string, iso: string) =>
    dateWhereMatches({ settledAt: null, paidAt: new Date(iso) }, dayFilter(zone, day));

  it.each([
    ["a typed day", "America/Chicago", "2026-12-24T00:00:00.000Z", "2026-12-24"],
    ["a real moment at 8 PM", "America/Chicago", "2026-12-25T02:00:00.000Z", "2026-12-24"],
    // the known ambiguity: 6 PM CST is exactly 00:00Z, so it reads as the next typed day
    ["exactly 6 PM Chicago", "America/Chicago", "2026-12-25T00:00:00.000Z", "2026-12-25"],
    ["pre SA-943 PR-A typed day", "America/Chicago", "2026-10-05T00:00:00.000Z", "2026-10-05"],
    ["post SA-943 PR-A past day", "America/Chicago", "2026-10-05T05:00:00.000Z", "2026-10-05"],
    ["east: typed day", "Australia/Sydney", "2026-10-05T00:00:00.000Z", "2026-10-05"],
    ["east: local midnight", "Australia/Sydney", "2026-10-04T13:00:00.000Z", "2026-10-05"],
    ["east: 9 AM today", "Australia/Sydney", "2026-10-04T22:00:00.000Z", "2026-10-05"],
  ])("%s (%s %s) is on %s only", (_name, zone, iso, day) => {
    expect(collectedDayOf(new Date(iso), zone)).toBe(day);
    expect(holds(zone, day, iso)).toBe(true);
    for (const off of [-DAY, DAY])
      expect(holds(zone, new Date(stamp(day) + off).toISOString().slice(0, 10), iso)).toBe(false);
  });

  it("the bank date wins over the payment date when there is one", () => {
    const where = dayFilter("America/Chicago", "2026-12-24");
    const paidAt = new Date("2026-12-24T18:00:00.000Z");
    const later = new Date("2026-12-28T00:00:00.000Z");
    expect(dateWhereMatches({ settledAt: later, paidAt }, where)).toBe(false);
    expect(dateWhereMatches({ settledAt: paidAt, paidAt: later }, where)).toBe(true);
  });
});
