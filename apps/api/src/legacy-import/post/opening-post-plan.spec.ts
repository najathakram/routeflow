import { markerCandidates, openingMarker } from "./opening-marker";
import { planOpeningPost, type OpeningPlanInput, type OpeningPlanRow } from "./opening-post-plan";

/**
 * REG-IF3B PR6 (panel 2026-12-03 if3b-post-opening-items, rulings 1, 3, 5): the pure opening-items planner. It never
 * writes and never reserves a number; it says per customer (RouteFlow's customer id, not the file's text) what would
 * post, what is already posted or reversed, and why a customer is held.
 */
let n = 0;
const row = (over: Partial<OpeningPlanRow> = {}): OpeningPlanRow => {
  n += 1;
  return {
    source: "QUICKBOOKS",
    sourceKey: `untyped+:INV-${n}`,
    sourceTxnSpace: null,
    sourceTxnId: null,
    sourceNumber: `INV-${n}`,
    kind: "INVOICE",
    balance: 10,
    docDate: "2026-10-01",
    dueDate: "2026-12-31",
    sourceCustomerKey: "Acme Foods",
    customerId: "c-1",
    ...over,
  };
};
const input = (rows: OpeningPlanRow[], over: Partial<OpeningPlanInput> = {}): OpeningPlanInput => ({
  batchId: "b-1",
  cutoverDate: "2026-11-30",
  today: "2026-12-04",
  rows,
  sourceAmounts: rows.map((r) => ({
    customer: r.sourceCustomerKey,
    balance: r.kind === "CREDIT_MEMO" ? -r.balance : r.balance,
  })),
  removedCustomerIds: [],
  posted: new Map(),
  errorItemCustomerKeys: [],
  moneySinceCutover: [],
  ...over,
});

describe("REG-IF3B PR6 opening marker", () => {
  it("the marker is the staged identity, source and key, and the only candidate today", () => {
    const r = { source: "QUICKBOOKS" as const, sourceKey: "untyped+:INV-1001" };
    expect(openingMarker(r)).toBe("QUICKBOOKS:untyped+:INV-1001");
    expect(markerCandidates({ ...r, sourceTxnSpace: "qbd", sourceTxnId: "77-1" })).toEqual([
      "QUICKBOOKS:untyped+:INV-1001",
    ]);
  });
});

describe("REG-IF3B PR6 planOpeningPost", () => {
  it("gate is per customerId: two spellings, one customer, a held ERROR item of 20.00 holds TOTALS_DIFFER", () => {
    const rows = [
      row({ sourceCustomerKey: "Acme Foods", balance: 100 }),
      row({ sourceCustomerKey: "ACME FOODS.", balance: 50 }),
    ];
    const base = input(rows);
    const plan = planOpeningPost({
      ...base,
      sourceAmounts: [...base.sourceAmounts, { customer: "ACME FOODS.", balance: 20 }],
      errorItemCustomerKeys: ["ACME FOODS."],
    });
    expect(plan.customers).toHaveLength(1);
    const [c] = plan.customers;
    expect(c.customerId).toBe("c-1");
    expect(c.sourceCustomerKeys).toEqual(["ACME FOODS.", "Acme Foods"]);
    expect(c.stagedNetCents).toBe(15000);
    expect(c.sourceNetCents).toBe(17000);
    expect(c.hold).toEqual({ code: "TOTALS_DIFFER", amountCents: 2000 });
    expect(plan.totals).toMatchObject({ invoices: 0, credits: 0, netCents: 0, heldCustomers: 1 });
  });

  it("a removed customer holds CUSTOMER_REMOVED; rows with no customer hold NO_CUSTOMER", () => {
    const plan = planOpeningPost(
      input(
        [row({ customerId: "c-gone" }), row({ customerId: null, sourceCustomerKey: "Nobody" })],
        {
          removedCustomerIds: ["c-gone"],
        },
      ),
    );
    const hold = (id: string | null) => plan.customers.find((c) => c.customerId === id)!.hold;
    expect(hold("c-gone")).toEqual({ code: "CUSTOMER_REMOVED" });
    expect(hold(null)).toEqual({ code: "NO_CUSTOMER" });
    expect(plan.totals.heldCustomers).toBe(2);
  });

  it("an amount too large to hold is held; a negative balance posts one credit and no invoice", () => {
    const big = planOpeningPost(input([row({ balance: 100000000 })]));
    expect(big.customers[0].hold).toEqual({ code: "AMOUNT_TOO_LARGE", amountCents: 10000000000 });
    const credit = planOpeningPost(input([row({ kind: "CREDIT_MEMO", balance: 25 })]));
    expect(credit.customers[0].hold).toBeNull();
    expect(credit.customers[0].items).toEqual([
      expect.objectContaining({ kind: "CREDIT", amountCents: 2500, state: "WILL_POST" }),
    ]);
    expect(credit.totals).toMatchObject({ invoices: 0, credits: 1, netCents: -2500 });
  });

  it("unapplied money since the cutover holds until acknowledged; fully applied money only informs", () => {
    const money = [{ customerId: "c-1", unappliedCents: 30000, appliedCents: 0 }];
    const held = planOpeningPost(input([row({ balance: 300 })], { moneySinceCutover: money }));
    expect(held.customers[0].hold).toEqual({ code: "MONEY_SINCE_CUTOVER", amountCents: 30000 });
    const acked = planOpeningPost(
      input([row({ balance: 300 })], {
        moneySinceCutover: money,
        acknowledgedCustomerIds: ["c-1"],
      }),
    );
    expect(acked.customers[0].hold).toBeNull();
    const applied = planOpeningPost(
      input([row({ balance: 300 })], {
        moneySinceCutover: [{ customerId: "c-1", unappliedCents: 0, appliedCents: 30000 }],
      }),
    );
    expect(applied.customers[0].hold).toBeNull();
    expect(applied.customers[0].appliedSinceCutoverCents).toBe(30000);
  });

  it("posted and reversed rows are not planned; reversed rows leave both sides of the gate", () => {
    const sent = row({ balance: 40 });
    const voided = row({ balance: 30 });
    const zeroed = row({ kind: "CREDIT_MEMO", balance: 5 });
    const fresh = row({ balance: 12.34, dueDate: "2026-11-01" });
    const plan = planOpeningPost(
      input([sent, voided, zeroed, fresh], {
        posted: new Map([
          [openingMarker(sent), "POSTED"],
          [openingMarker(voided), "REVERSED"],
          [openingMarker(zeroed), "REVERSED"],
        ]),
      }),
    );
    const [c] = plan.customers;
    expect(c.items.map((i) => i.state)).toEqual(["POSTED", "REVERSED", "REVERSED", "WILL_POST"]);
    expect(c.hold).toBeNull();
    expect(c.stagedNetCents).toBe(5234);
    expect(c.sourceNetCents).toBe(5234);
    expect(plan.totals).toEqual({
      invoices: 1,
      credits: 0,
      netCents: 1234,
      pastDue: 1,
      heldCustomers: 0,
    });
  });

  it("an ERROR item with the totals still equal holds HAS_ERROR_ITEM", () => {
    const plan = planOpeningPost(input([row()], { errorItemCustomerKeys: ["Acme Foods"] }));
    expect(plan.customers[0].hold).toEqual({ code: "HAS_ERROR_ITEM" });
  });
});
