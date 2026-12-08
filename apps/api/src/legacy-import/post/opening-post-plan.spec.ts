import { markerCandidates, openingMarker } from "./opening-marker";
import { signedCents } from "../opening-balance/open-items-reconcile";
import {
  isPostingCustomer,
  planOpeningPost,
  willPostItems,
  type OpeningPlan,
  type OpeningPlanInput,
  type OpeningPlanRow,
} from "./opening-post-plan";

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

  it("pc-6 F2: a held item's text joins its customer the way staging binds (normalised name), never a new group", () => {
    const base = input([row({ sourceCustomerKey: "Acme Foods", balance: 100 })]);
    const plan = planOpeningPost({
      ...base,
      sourceAmounts: [...base.sourceAmounts, { customer: "ACME FOODS.", balance: 20 }],
      errorItemCustomerKeys: ["ACME FOODS."],
    });
    expect(plan.customers).toHaveLength(1);
    expect(plan.customers[0].customerId).toBe("c-1");
    expect(plan.customers[0].sourceNetCents).toBe(12000);
    expect(plan.customers[0].hold).toEqual({ code: "TOTALS_DIFFER", amountCents: 2000 });
    expect(plan.totals).toMatchObject({ invoices: 0, netCents: 0, heldCustomers: 1 });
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

  it("R-IF3B-6a: a customer whose only file items are errors is held, never dropped", () => {
    const base = input([row({ balance: 100 })]);
    const beta = { customer: "Beta Shop", balance: 250 };
    const plan = planOpeningPost({
      ...base,
      sourceAmounts: [...base.sourceAmounts, beta],
      errorItemCustomerKeys: ["Beta Shop"],
    });
    expect(plan.customers).toHaveLength(2);
    expect(plan.customers[1]).toEqual({
      customerId: null,
      sourceCustomerKeys: ["Beta Shop"],
      items: [],
      stagedNetCents: 0,
      sourceNetCents: 25000,
      hold: { code: "HAS_ERROR_ITEM" },
    });
    expect(plan.totals.heldCustomers).toBe(1);
    const noError = planOpeningPost({ ...base, sourceAmounts: [...base.sourceAmounts, beta] });
    expect(noError.customers[1].hold).toEqual({ code: "TOTALS_DIFFER", amountCents: 25000 });
  });

  it("R-IF3B-6a pin: every file amount stays in the plan (customers' source nets plus reversed items)", () => {
    const fileCents = (i: OpeningPlanInput) =>
      i.sourceAmounts.reduce((a, s) => a + signedCents(s.balance), 0);
    const planCents = (p: OpeningPlan) =>
      p.customers.reduce((a, c) => a + c.sourceNetCents, 0) +
      p.customers
        .flatMap((c) => c.items)
        .filter((i) => i.state === "REVERSED")
        .reduce((a, i) => a + (i.kind === "CREDIT" ? -i.amountCents : i.amountCents), 0);
    const voided = row({ balance: 30 });
    const zeroed = row({ kind: "CREDIT_MEMO", balance: 5 });
    const rows = [
      row({ balance: 100 }),
      row({ sourceCustomerKey: "ACME FOODS.", balance: 50 }),
      voided,
      zeroed,
      row({ customerId: null, sourceCustomerKey: "Nobody", balance: 7.5 }),
      row({
        customerId: "c-gone",
        sourceCustomerKey: "Gone Ltd",
        kind: "CREDIT_MEMO",
        balance: 12,
      }),
    ];
    const base = input(rows, {
      posted: new Map([
        [openingMarker(voided), "REVERSED"],
        [openingMarker(zeroed), "REVERSED"],
      ]),
      removedCustomerIds: ["c-gone"],
    });
    const fixtures: OpeningPlanInput[] = [
      base,
      {
        ...base,
        sourceAmounts: [
          ...base.sourceAmounts,
          { customer: "ACME FOODS.", balance: 20 },
          { customer: "Beta Shop", balance: 250 },
          { customer: "Credit Only", balance: -40 },
        ],
        errorItemCustomerKeys: ["ACME FOODS.", "Beta Shop"],
      },
    ];
    for (const f of fixtures) expect(planCents(planOpeningPost(f))).toBe(fileCents(f));
    // pc-6 mutant: an unstaged credit-only customer's net stays signed, its held amount is unsigned.
    const creditOnly = planOpeningPost(fixtures[1]).customers.find(
      (c) => c.sourceCustomerKeys[0] === "Credit Only",
    )!;
    expect(creditOnly.sourceNetCents).toBe(-4000);
    expect(creditOnly.hold).toEqual({ code: "TOTALS_DIFFER", amountCents: 4000 });
  });

  it("an ERROR item with the totals still equal holds HAS_ERROR_ITEM", () => {
    const plan = planOpeningPost(input([row()], { errorItemCustomerKeys: ["Acme Foods"] }));
    expect(plan.customers[0].hold).toEqual({ code: "HAS_ERROR_ITEM" });
  });
});

describe("IF-3c PR 24a planner additions", () => {
  it("a 0.00 balance is ZERO_AMOUNT: never WILL_POST, so no invoice and no number; a posted marker still wins", () => {
    const zero = row({ balance: 0 });
    const posted = row({ balance: 0 });
    const plan = planOpeningPost(
      input([zero, posted, row({ balance: 5 })], {
        posted: new Map([[openingMarker(posted), "POSTED"]]),
      }),
    );
    const c = plan.customers[0];
    expect(c.items.map((i) => i.state)).toEqual(["ZERO_AMOUNT", "POSTED", "WILL_POST"]);
    expect(c.hold).toBeNull();
    expect(plan.totals).toMatchObject({ invoices: 1, netCents: 500 });
  });

  it("a customer with only 0.00 items does not post (nothing left to write)", () => {
    const plan = planOpeningPost(input([row({ balance: 0 })]));
    expect(plan.customers.filter(isPostingCustomer)).toEqual([]);
  });

  it("a negative balance holds the customer as NEGATIVE_AMOUNT, an issue, not a run stop", () => {
    const plan = planOpeningPost(
      input([row({ balance: -5 }), row({ customerId: "c-2", sourceCustomerKey: "Beta" })]),
    );
    expect(plan.customers[0].hold).toEqual({ code: "NEGATIVE_AMOUNT", amountCents: -500 });
    expect(plan.customers.filter(isPostingCustomer).map((c) => c.customerId)).toEqual(["c-2"]);
  });

  it("every item carries the candidates list, and `isPostingCustomer` is the one predicate for who posts", () => {
    const plan = planOpeningPost(
      input([row({}), row({ customerId: null, sourceCustomerKey: "Nobody Ltd" })]),
    );
    for (const c of plan.customers) for (const i of c.items) expect(i.markers).toEqual([i.marker]);
    const matched = plan.customers.find((c) => c.customerId === "c-1")!;
    expect(isPostingCustomer(matched)).toBe(true);
    expect(willPostItems(matched)).toHaveLength(1);
    expect(isPostingCustomer({ ...matched, hold: { code: "NO_CUSTOMER" } })).toBe(false);
    expect(isPostingCustomer({ ...matched, customerId: null })).toBe(false);
    expect(plan.totals.invoices).toBe(1); // the unmatched (held) customer's item is not counted
  });
});
