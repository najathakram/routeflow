import {
  assertMoneyInvariants,
  assertStoredTotalsReconcile,
  MoneyInvariantError,
} from "./money-invariants";

describe("assertMoneyInvariants", () => {
  it("passes for an ordinary, fully-positive breakdown", () => {
    expect(() =>
      assertMoneyInvariants({ subtotal: 100, discount: 10, tax: 8, shipping: 5, total: 103 }),
    ).not.toThrow();
  });

  it("passes with discount/tax/shipping omitted (default to 0)", () => {
    expect(() => assertMoneyInvariants({ subtotal: 50, total: 50 })).not.toThrow();
  });

  it.each([
    ["subtotal", { subtotal: -1, total: -1 }],
    ["discount", { subtotal: 10, discount: -5, total: 15 }],
    ["tax", { subtotal: 10, tax: -1, total: 9 }],
    ["shipping", { subtotal: 10, shipping: -1, total: 9 }],
    ["total", { subtotal: 10, total: -1 }],
  ])("throws MoneyInvariantError when %s is negative", (name, input) => {
    expect(() => assertMoneyInvariants(input as any)).toThrow(MoneyInvariantError);
    try {
      assertMoneyInvariants(input as any);
    } catch (e) {
      expect((e as MoneyInvariantError).code).toBe("MONEY_INVARIANT");
      expect((e as MoneyInvariantError).message).toContain(name);
    }
  });

  it.each([
    ["subtotal", { subtotal: NaN, total: 0 }],
    ["total", { subtotal: 10, total: NaN }],
    ["subtotal (Infinity)", { subtotal: Infinity, total: 0 }],
    ["total (Infinity)", { subtotal: 10, total: Infinity }],
  ])(
    "throws MoneyInvariantError when %s is NaN/Infinity (Opus review of 942d5d69: NaN < 0 is false, a negative-only check misses this)",
    (_name, input) => {
      expect(() => assertMoneyInvariants(input as any)).toThrow(MoneyInvariantError);
    },
  );

  it("REG (Opus review of 942d5d69): a freeform estimate line with no unitPrice — Number(undefined) is NaN — is caught, not silently let through", () => {
    // Mirrors estimates.service.ts's freeform-item branch: `unitPrice = Number(i.unitPrice)`
    // when i.unitPrice is undefined produces NaN, which would otherwise flow
    // straight through `subtotal - discount + tax` as NaN — a corrupt write,
    // not a caught 400.
    const unitPrice = Number(undefined);
    const subtotal = 1 * unitPrice;
    expect(() => assertMoneyInvariants({ subtotal, total: subtotal })).toThrow(MoneyInvariantError);
  });

  it("throws MoneyInvariantError when discount exceeds subtotal, even with a total the caller computed as non-negative", () => {
    // Mirrors the B451 gap-4 repro: subtotal 4.99, discount 500 — a caller that
    // (wrongly) floors `total` at 0 before calling this would otherwise sneak
    // past a total-only check. The discount>subtotal check is independent.
    expect(() => assertMoneyInvariants({ subtotal: 4.99, discount: 500, total: 0 })).toThrow(
      MoneyInvariantError,
    );
  });

  it("REGRESSION PIN (B451): the exact orders.service.ts gap-4 repro throws", () => {
    // 1 x $4.99 line, discountAmount 500 — total = 4.99 - 500 = -495.01.
    const subtotal = 4.99;
    const discount = 500;
    const total = subtotal - discount;
    expect(() => assertMoneyInvariants({ subtotal, discount, total })).toThrow(MoneyInvariantError);
  });

  it("REGRESSION PIN (B451): the exact estimates.service.ts gap-4 repro throws", () => {
    // No items -> subtotal 0, discount 500 -> total = -500.
    const subtotal = 0;
    const discount = 500;
    const total = subtotal - discount;
    expect(() => assertMoneyInvariants({ subtotal, discount, total })).toThrow(MoneyInvariantError);
  });

  it("REGRESSION PIN (B451): the exact vendor-bills.service.ts gap-4 repro throws", () => {
    // qty 1, unitCost -500 -> pre-tax items total -500, no tax -> totalOwed -500.
    const itemsTotal = -500;
    const tax = 0;
    const totalOwed = itemsTotal + tax;
    expect(() => assertMoneyInvariants({ subtotal: itemsTotal, tax, total: totalOwed })).toThrow(
      MoneyInvariantError,
    );
  });
});

describe("assertStoredTotalsReconcile (W-2474)", () => {
  const exact = { lineSubtotals: [60, 40], subtotal: 100, discount: 10, tax: 8, total: 98 };

  it("passes an exact stored row and an absent discount or tax", () => {
    expect(() => assertStoredTotalsReconcile(exact)).not.toThrow();
    expect(() =>
      assertStoredTotalsReconcile({ lineSubtotals: [25.8], subtotal: 25.8, total: 25.8 }),
    ).not.toThrow();
  });

  it("passes float noise (0.1 + 0.2 against 0.3)", () => {
    expect(() =>
      assertStoredTotalsReconcile({
        lineSubtotals: [0.1, 0.2],
        subtotal: 0.3,
        total: 0.3,
      }),
    ).not.toThrow();
  });

  it("throws when the lines do not sum to the subtotal", () => {
    expect(() =>
      assertStoredTotalsReconcile({ lineSubtotals: [60, 40], subtotal: 120, total: 120 }),
    ).toThrow(MoneyInvariantError);
  });

  it("throws when subtotal - discount + tax is not the total", () => {
    let err: unknown;
    try {
      assertStoredTotalsReconcile({
        lineSubtotals: [100],
        subtotal: 100,
        tax: 8,
        total: 10019,
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MoneyInvariantError);
    expect((err as MoneyInvariantError).code).toBe("MONEY_INVARIANT");
  });

  it("throws for a figure that cannot be read as money", () => {
    expect(() =>
      assertStoredTotalsReconcile({ lineSubtotals: [NaN], subtotal: 1, total: 1 }),
    ).toThrow(MoneyInvariantError);
  });

  it("is off by one cent when the total is one cent off", () => {
    expect(() =>
      assertStoredTotalsReconcile({ lineSubtotals: [100], subtotal: 100, total: 100.01 }),
    ).toThrow(MoneyInvariantError);
  });
});
