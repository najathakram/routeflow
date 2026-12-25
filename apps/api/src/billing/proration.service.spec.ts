import { BadRequestException } from "@nestjs/common";
import { ProrationService } from "./proration.service";

function catalog() {
  return {
    definitions: [
      { planKey: "STARTER", name: "Starter", monthlyPrice: 59, annualPrice: 590, isCustom: false },
      { planKey: "TEAM", name: "Team", monthlyPrice: 149, annualPrice: 1490, isCustom: false },
      {
        planKey: "BUSINESS",
        name: "Business",
        monthlyPrice: 349,
        annualPrice: 3490,
        isCustom: false,
      },
      {
        planKey: "ENTERPRISE",
        name: "Enterprise",
        monthlyPrice: null,
        annualPrice: null,
        isCustom: true,
      },
    ],
    addonSkus: [
      { sku: "SEAT_EXTRA", name: "Extra seat", monthlyPrice: 12, includedAtPlan: null },
      { sku: "BUYER_PORTAL", name: "Buyer portal", monthlyPrice: 49, includedAtPlan: "BUSINESS" },
      { sku: "OCR_PACK_250", name: "OCR pack", monthlyPrice: 19, includedAtPlan: null },
    ],
  };
}

function makeService(
  sub?: { cycle?: string; periodStart: Date; periodEnd: Date; planVersionId?: string } | null,
  pinned?: { id: string; price?: number },
) {
  const prisma = {
    tenantSubscription: { findUnique: jest.fn().mockResolvedValue(sub ?? null) },
  } as any;
  const cat = {
    getPublishedCatalog: jest.fn().mockResolvedValue(catalog()),
    // SA-815e: a pinned version answers with ITS OWN add-on price
    getVersionForTenant: jest.fn(async (id: string | null) =>
      pinned && id === pinned.id
        ? {
            id,
            ...catalog(),
            // no price = a version that predates the SKU (lists none)
            addonSkus:
              pinned.price === undefined
                ? []
                : catalog().addonSkus.map((s) => ({ ...s, monthlyPrice: pinned.price })),
          }
        : catalog(),
    ),
  } as any;
  return new ProrationService(prisma, cat);
}

const DAY = 24 * 60 * 60 * 1000;

describe("ProrationService.quote", () => {
  it("prices a monthly plan + non-included add-on", async () => {
    const q = await makeService().quote({
      planKey: "TEAM",
      cycle: "MONTHLY",
      addons: [{ sku: "SEAT_EXTRA", quantity: 2 }],
    });
    expect(q.lines).toEqual([
      expect.objectContaining({ type: "plan", key: "TEAM", monthly: 149, cyclePrice: 149 }),
      expect.objectContaining({
        type: "addon",
        key: "SEAT_EXTRA",
        quantity: 2,
        monthly: 24,
        cyclePrice: 24,
      }),
    ]);
    expect(q.subtotalMonthly).toBe(173);
    expect(q.dueToday).toBe(173);
    expect(q.annualSaving).toBe(0);
  });

  it("charges ×10 for annual and reports the 2-month saving", async () => {
    const q = await makeService().quote({ planKey: "TEAM", cycle: "ANNUAL" });
    expect(q.dueToday).toBe(1490); // 149 × 10
    expect(q.subtotalMonthly).toBe(149);
    expect(q.annualSaving).toBe(298); // 2 months
  });

  it("treats an add-on bundled at the plan as included (price 0)", async () => {
    const q = await makeService().quote({
      planKey: "BUSINESS",
      cycle: "MONTHLY",
      addons: [{ sku: "BUYER_PORTAL" }],
    });
    const portal = q.lines.find((l) => l.key === "BUYER_PORTAL");
    expect(portal).toMatchObject({ included: true, monthly: 0, cyclePrice: 0 });
    expect(q.dueToday).toBe(349); // portal free at Business
  });

  it("charges the à-la-carte add-on below its included plan", async () => {
    const q = await makeService().quote({
      planKey: "STARTER",
      cycle: "MONTHLY",
      addons: [{ sku: "BUYER_PORTAL" }],
    });
    expect(q.lines.find((l) => l.key === "BUYER_PORTAL")).toMatchObject({
      included: false,
      monthly: 49,
    });
    expect(q.dueToday).toBe(108); // 59 + 49
  });

  it("annual saving excludes included add-ons", async () => {
    const q = await makeService().quote({
      planKey: "BUSINESS",
      cycle: "ANNUAL",
      addons: [{ sku: "BUYER_PORTAL" }],
    });
    expect(q.annualSaving).toBe(698); // 2×349 only; portal is free, contributes 0
  });

  it("marks Enterprise as custom with nothing due today", async () => {
    const q = await makeService().quote({ planKey: "ENTERPRISE", cycle: "MONTHLY" });
    expect(q.isCustom).toBe(true);
    expect(q.dueToday).toBe(0);
  });

  it("rejects an unknown plan or add-on, and duplicate add-ons", async () => {
    const svc = makeService();
    await expect(svc.quote({ planKey: "NOPE", cycle: "MONTHLY" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      svc.quote({ planKey: "TEAM", cycle: "MONTHLY", addons: [{ sku: "NOPE" }] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.quote({
        planKey: "TEAM",
        cycle: "MONTHLY",
        addons: [{ sku: "SEAT_EXTRA" }, { sku: "SEAT_EXTRA" }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe("ProrationService.prorationPreview", () => {
  it("wires the sku price + a sane prorated charge (calendar-month fallback)", async () => {
    const p = await makeService(null).prorationPreview("t1", "SEAT_EXTRA");
    expect(p.sku).toBe("SEAT_EXTRA");
    expect(p.monthly).toBe(12);
    expect(p.daysInCycle).toBeGreaterThanOrEqual(28);
    expect(p.daysInCycle).toBeLessThanOrEqual(31);
    expect(p.proratedToday).toBeGreaterThanOrEqual(0);
    expect(p.proratedToday).toBeLessThanOrEqual(12);
  });

  it("rejects an unknown sku", async () => {
    await expect(makeService(null).prorationPreview("t1", "NOPE")).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it("prorates an ANNUAL subscriber over a MONTHLY window (never the 365-day period)", async () => {
    // Regression: add-ons bill monthly; dividing $12/mo over 365 days ~12× undercharges.
    const svc = makeService({
      cycle: "ANNUAL",
      periodStart: new Date("2026-07-01T00:00:00Z"),
      periodEnd: new Date("2027-07-01T00:00:00Z"),
    });
    const p = await svc.prorationPreview("t1", "SEAT_EXTRA");
    expect(p.daysInCycle).toBeLessThanOrEqual(31); // calendar month, not 365
    expect(p.proratedToday).toBeLessThanOrEqual(12); // a month's fraction, never < $1 for a fresh enable
  });

  it("uses the MONTHLY subscription period as the window", async () => {
    const now = new Date();
    const svc = makeService({
      cycle: "MONTHLY",
      periodStart: new Date(now.getTime() - 5 * DAY),
      periodEnd: new Date(now.getTime() + 25 * DAY),
    });
    const p = await svc.prorationPreview("t1", "SEAT_EXTRA");
    expect(p.daysInCycle).toBe(30); // the 30-day billing period, not the calendar month
    expect(p.proratedToday).toBeGreaterThan(0);
    expect(p.proratedToday).toBeLessThanOrEqual(12);
  });
});

// #2187 (SA-383): since B863 a 90/180-day manual row is stored as cycle MONTHLY. Both
// proration paths spread a MONTHLY price over that whole period — a 3×/6× under-quote. The
// non-ANNUAL quote is monthly × periodMonths × remaining / period; ANNUAL is untouched.
describe("#2187 manual rows with a 90/180-day period (SA-383)", () => {
  const NOW = new Date("2026-10-10T00:00:00Z");
  const row = (elapsedDays: number, periodDays: number, cycle = "MONTHLY") => ({
    cycle,
    periodStart: new Date(NOW.getTime() - elapsedDays * DAY),
    periodEnd: new Date(NOW.getTime() + (periodDays - elapsedDays) * DAY),
  });

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });
  afterEach(() => jest.useRealTimers());

  it("a 30-day row is unchanged: the delta over its own period", () => {
    expect(makeService().proratedDiff(row(10, 30), 30)).toBe(20);
  });

  it("the calendar-month fallback is unchanged (22 of October's 31 days left)", () => {
    const noPeriod = { cycle: "MONTHLY", periodStart: null, periodEnd: null };
    expect(makeService().proratedDiff(noPeriod, 30)).toBe(21.29);
  });

  it.each([
    [0, 90, 90], // 90-day row at term start ⇒ 3 × delta
    [45, 90, 45], // day 45 of 90 ⇒ 1.5 × delta
    [0, 180, 180], // 180-day row at term start ⇒ 6 × delta
    [150, 180, 30], // 30 days left of 180 ⇒ 1 × delta
  ])("proratedDiff: %i days into a %i-day row quotes %p for a $30 delta", (e, d, want) => {
    expect(makeService().proratedDiff(row(e, d), 30)).toBe(want);
  });

  it("ANNUAL is unchanged: annualPrice (×10) over the remaining year", () => {
    expect(makeService().proratedDiff(row(10, 365, "ANNUAL"), 30)).toBe(291.78);
  });

  // B1400 LOW-1 pin: proratedDiff keys on the cycle alone. A year checkout now writes ANNUAL, so it quotes the annual
  // price (291.78 above). A legacy year row still stamped MONTHLY (no backfill in B1400; the lead records those rows for
  // a DB sitting) quotes twelve monthly deltas: 30 x 12 x 355 / 365 = 350.14. The sitting flips this pin to 291.78.
  it("B1400 legacy pin: a year row stamped MONTHLY quotes twelve monthly deltas, not the annual price, until the backfill", () => {
    const legacy = { ...row(10, 365, "MONTHLY"), billingInterval: "year" };
    expect(makeService().proratedDiff(legacy, 30)).toBe(350.14);
  });

  it("add-on preview on a 90-day row: monthly × 3 × remaining / period, charged at period end", async () => {
    const r = row(10, 90);
    const p = await makeService(r).prorationPreview("t1", "SEAT_EXTRA");
    expect(p.monthly).toBe(12);
    expect(p.proratedToday).toBe(32); // 12 × 3 × 80 / 90
    expect(p.nextChargeAt).toBe(r.periodEnd.toISOString());
  });
});

describe("W-3061: a payment recorded early, so the row starts later", () => {
  const at = (iso: string) => jest.useFakeTimers({ now: new Date(iso) });
  const row = (start: string, days: number, cycle = "MONTHLY") => ({
    cycle,
    periodStart: new Date(start),
    periodEnd: new Date(Date.parse(start) + days * DAY),
  });
  afterEach(() => jest.useRealTimers());

  it("a $150 step on January 11 pays the days before January 20 as well as the 30 after", () => {
    at("2027-01-11T11:00:00Z");
    expect(makeService().proratedDiff(row("2027-01-20T15:00:00Z", 30), 150)).toBe(194.35);
  });

  it.each([
    [30, 145],
    [90, 445],
  ])("a %i-day row that has begun keeps its figure: $%d", (days, want) => {
    at("2027-01-11T11:00:00Z");
    expect(makeService().proratedDiff(row("2027-01-10T11:00:00Z", days), 150)).toBe(want);
  });

  it("a year ahead: twelve months less a day and the last 30 days, not the rest of this month", () => {
    at("2027-01-11T15:00:00Z");
    // 30 days in two Januaries, 11 whole months, then the row's own month
    expect(makeService().proratedDiff(row("2028-01-10T15:00:00Z", 30), 150)).toBe(1945.16);
  });

  it("a yearly row that starts later", () => {
    at("2027-01-11T11:00:00Z");
    expect(makeService().proratedDiff(row("2027-01-20T15:00:00Z", 365, "ANNUAL"), 150)).toBe(
      1544.35,
    );
  });

  it("the add-on preview adds the same days", async () => {
    at("2027-01-11T11:00:00Z");
    const p = await makeService(row("2027-01-20T15:00:00Z", 30)).prorationPreview(
      "t1",
      "SEAT_EXTRA",
    );
    expect(p.proratedToday).toBe(15.55); // $12 and 9 days 4 hours of January
  });
});

describe("SA-815e: the preview quotes the add-on at the tenant's PINNED version", () => {
  it("pinned v-old SEAT_EXTRA $9 / published $12 -> the preview shows $9 (the price the enable writes and the checkout bills)", async () => {
    const now = new Date();
    const svc = makeService(
      {
        cycle: "MONTHLY",
        planVersionId: "v-old",
        periodStart: new Date(now.getTime() - 5 * DAY),
        periodEnd: new Date(now.getTime() + 25 * DAY),
      },
      { id: "v-old", price: 9 },
    );
    const p = await svc.prorationPreview("t1", "SEAT_EXTRA");
    expect(p.monthly).toBe(9);
    expect(p.proratedToday).toBeLessThanOrEqual(9);
  });

  it("a SKU the pinned version predates falls back to the published price", async () => {
    const svc = makeService(
      {
        cycle: "MONTHLY",
        planVersionId: "v-old",
        periodStart: new Date(0),
        periodEnd: new Date(1),
      },
      { id: "v-old" },
    );
    const p = await svc.prorationPreview("t1", "SEAT_EXTRA");
    expect(p.monthly).toBe(12);
  });
});
