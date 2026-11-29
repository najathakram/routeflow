/**
 * SA-1304 Y2 (W-1433): the run-rate parity. `monthlyRunRate` (packages/pricing) of a MONTHLY row must equal today's
 * `MrrService.priceSubscription` figure, to the cent, for every row shape the call sites hand it. It lives here, never in
 * `packages/pricing`, because it imports both.
 *
 * The shapes are the sites that pass `NO_SNAPSHOT_BEFORE_Y4A` (no-snapshot-before-y4a.pin.spec.ts lists them) plus the
 * inline formula of `billing-cron.service.ts` (applyScheduledCancellations), which Y4a moves onto `runRateDelta`.
 * Any drift here means a Y4a switch would move MRR on a monthly row.
 */
import { Prisma } from "@prisma/client";
import { NO_SNAPSHOT_BEFORE_Y4A, monthlyRunRate, roundMoney } from "@routeflow/pricing";
import { MrrService } from "./mrr.service";

type Money = Prisma.Decimal | number | null;
const dec = (v: number | null): Money => (v == null ? null : new Prisma.Decimal(v));

/** The inline formula `billing-cron.service.ts` writes today (`applyScheduledCancellations`), kept verbatim as the oracle. */
function cronInlineContribution(
  sub: { basePriceSnapshot: Money; discount: Money },
  addons: { priceSnapshot: Money; quantity: number }[],
): number {
  const addonMrr = addons.reduce(
    (sum, a) => sum + (a.priceSnapshot != null ? Number(a.priceSnapshot) : 0) * a.quantity,
    0,
  );
  return roundMoney(
    (sub.basePriceSnapshot != null ? Number(sub.basePriceSnapshot) : 0) +
      addonMrr -
      Number(sub.discount ?? 0),
  );
}

const BASES = [null, 0, 99, 249, 33.33, 499.99];
const DISCOUNTS = [null, 0, 9.99, 50, 600];
const ADDON_SETS: Array<Array<{ price: number | null; qty: number }>> = [
  [],
  [{ price: 7, qty: 1 }],
  [{ price: 7, qty: 3 }],
  [
    { price: 0.07, qty: 3 },
    { price: 12.34, qty: 2 },
  ],
  [{ price: null, qty: 2 }],
  [
    { price: 15, qty: 4 },
    { price: 49, qty: 1 },
    { price: 19.99, qty: 7 },
  ],
];

describe("monthlyRunRate parity with priceSubscription (MONTHLY rows, no snapshot)", () => {
  const mrr = new MrrService({} as never);

  const cases: Array<[string, number | null, number | null, (typeof ADDON_SETS)[number]]> = [];
  for (const base of BASES)
    for (const discount of DISCOUNTS)
      for (const addons of ADDON_SETS)
        cases.push([
          `base ${base} discount ${discount} addons ${JSON.stringify(addons)}`,
          base,
          discount,
          addons,
        ]);

  it.each(cases)("platform-admin / mrr row shape: %s", (_name, base, discount, addons) => {
    const sub = { basePriceSnapshot: dec(base), discount: dec(discount) };
    const lines = addons.map((a) => ({ priceSnapshot: dec(a.price), quantity: a.qty }));
    const expected = mrr.priceSubscription(
      { ...sub, annualPriceSnapshot: NO_SNAPSHOT_BEFORE_Y4A },
      lines,
    );
    expect(monthlyRunRate({ ...sub, annualPriceSnapshot: NO_SNAPSHOT_BEFORE_Y4A }, lines)).toBe(
      expected,
    );
  });

  it.each(cases)("billing-cron inline formula shape: %s", (_name, base, discount, addons) => {
    const sub = { basePriceSnapshot: dec(base), discount: dec(discount) };
    const lines = addons.map((a) => ({ priceSnapshot: dec(a.price), quantity: a.qty }));
    expect(monthlyRunRate({ ...sub, annualPriceSnapshot: NO_SNAPSHOT_BEFORE_Y4A }, lines)).toBe(
      cronInlineContribution(sub, lines),
    );
  });

  it("billing-cron churn row (SA-B 7252707670): base, two billable add-ons with quantities and a discount book master's inline figure", () => {
    const sub = { basePriceSnapshot: dec(249), discount: dec(24.9) };
    const lines = [
      { priceSnapshot: dec(15), quantity: 4 },
      { priceSnapshot: dec(0.07), quantity: 3 },
    ];
    const churn = monthlyRunRate({ ...sub, annualPriceSnapshot: NO_SNAPSHOT_BEFORE_Y4A }, lines);
    expect(churn).toBe(cronInlineContribution(sub, lines));
    expect(churn).toBe(284.31);
    expect(churn).toBe(
      mrr.priceSubscription({ ...sub, annualPriceSnapshot: NO_SNAPSHOT_BEFORE_Y4A }, lines),
    );
  });

  it("the platform-admin :1688 shape (a base-only row, no add-ons) agrees", () => {
    const row = {
      basePriceSnapshot: new Prisma.Decimal("499.00"),
      discount: null,
      annualPriceSnapshot: NO_SNAPSHOT_BEFORE_Y4A,
    };
    expect(monthlyRunRate(row, [])).toBe(mrr.priceSubscription(row, []));
    expect(monthlyRunRate(row, [])).toBe(499);
  });

  it("a row with a year figure is NOT priceSubscription's figure: the helper reads the year (the seam Y4a wires)", () => {
    const sub = { basePriceSnapshot: dec(499), discount: dec(null) };
    const yearly = { ...sub, annualPriceSnapshot: dec(4990) };
    expect(monthlyRunRate(yearly, [])).toBe(415.83);
    expect(mrr.priceSubscription({ ...sub, annualPriceSnapshot: null }, [])).toBe(499);
  });
});
