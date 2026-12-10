import { renderDryRunCsv, renderDryRunText } from "./opening-dry-run";
import { planOpeningPost, type OpeningPlan, type OpeningPlanItem } from "./opening-post-plan";

/**
 * REG-IF3B PR6 (ruling 7: run 1 is API-led): the dry-run text with the User seat's exact strings, the CSV of every
 * item.
 */
const item = (over: Partial<OpeningPlanItem>): OpeningPlanItem => ({
  marker: "QUICKBOOKS:untyped+:INV-1",
  markers: [over.marker ?? "QUICKBOOKS:untyped+:INV-1"],
  kind: "INVOICE",
  sourceNumber: "INV-1",
  docDate: "2026-10-01",
  dueDate: "2026-11-01",
  amountCents: 1234,
  state: "WILL_POST",
  ...over,
});

const PLAN: OpeningPlan = {
  batchId: "b-1",
  cutoverDate: "2026-11-30",
  customers: [
    {
      customerId: "c-1",
      sourceCustomerKeys: ["Acme Foods"],
      items: [
        item({}),
        item({
          marker: "QUICKBOOKS:untyped-:CM-2",
          kind: "CREDIT",
          sourceNumber: "CM-2",
          amountCents: 500,
        }),
      ],
      stagedNetCents: 734,
      sourceNetCents: 734,
      hold: null,
    },
    {
      customerId: null,
      sourceCustomerKeys: ["Nobody Ltd"],
      items: [
        item({ marker: "QUICKBOOKS:untyped+:INV-3", sourceNumber: "INV-3", amountCents: 2000 }),
      ],
      stagedNetCents: 2000,
      sourceNetCents: 2000,
      hold: { code: "NO_CUSTOMER" },
    },
    {
      customerId: "c-2",
      sourceCustomerKeys: ["Beta Shop"],
      items: [
        item({ marker: "QUICKBOOKS:untyped+:INV-4", sourceNumber: "INV-4", amountCents: 15000 }),
      ],
      stagedNetCents: 15000,
      sourceNetCents: 17000,
      hold: { code: "TOTALS_DIFFER", amountCents: 2000 },
    },
  ],
  totals: { invoices: 1, credits: 1, netCents: 734, pastDue: 1, heldCustomers: 2 },
};

describe("REG-IF3B PR6 dry run", () => {
  it("the text uses the exact strings and names each held customer's reason", () => {
    expect(renderDryRunText(PLAN, "Acme Test Co").split("\n")).toEqual([
      "Preview. Nothing has been posted yet.",
      "Will post: 1 invoices ($12.34) for 1 customers.",
      "Already past due on posting: 1 invoices. They will show as Overdue straight away.",
      "Held: 2 customers (2 items, $190.00). Held customers are not posted.",
      "Nobody Ltd: No matching customer in RouteFlow. Match or create the customer, then upload again.",
      "Beta Shop: Your total is $170.00, but the invoices add up to $150.00 ($20.00 apart). Check the report, then upload it again.",
      "Reminders: Off. Credit limit: opening balances are not counted.",
      "To post, type the business name to confirm.",
    ]);
  });

  it("the other held reasons use the brief's strings", () => {
    const one = (hold: OpeningPlan["customers"][number]["hold"]) =>
      renderDryRunText(
        { ...PLAN, customers: [{ ...PLAN.customers[0], hold }] },
        "Acme Test Co",
      ).split("\n")[4];
    expect(one({ code: "CUSTOMER_REMOVED" })).toBe(
      "Acme Foods: Customer was deleted after upload.",
    );
    expect(one({ code: "AMOUNT_TOO_LARGE", amountCents: 10000000000 })).toBe(
      "Acme Foods: An item of $100,000,000.00 is larger than one invoice or credit can hold. Split it in your file, then upload again.",
    );
    expect(one({ code: "NEGATIVE_AMOUNT", amountCents: -500 })).toBe(
      "Acme Foods: An item has a negative balance of -$5.00. Fix the sign in your file, then upload again.",
    );
    expect(one({ code: "HAS_ERROR_ITEM" })).toBe(
      "Acme Foods: An item for this customer has an error in the file. Fix the file, then upload again.",
    );
    expect(one({ code: "MONEY_SINCE_CUTOVER", amountCents: 30000 })).toBe(
      "Acme Foods: $300.00 received since the cutover day is not yet applied. Confirm it is not already in your file.",
    );
  });

  it("R-IF3B-6b: a customer whose only file items are errors prints its held line and counts in Held", () => {
    const plan = planOpeningPost({
      batchId: "b-1",
      cutoverDate: "2026-11-30",
      today: "2026-12-04",
      rows: [
        {
          source: "QUICKBOOKS",
          sourceKey: "untyped+:inv-1",
          sourceTxnSpace: null,
          sourceTxnId: null,
          sourceNumber: "INV-1",
          kind: "INVOICE",
          balance: 100,
          docDate: "2026-10-01",
          dueDate: "2026-12-31",
          sourceCustomerKey: "Acme Foods",
          customerId: "c-1",
        },
      ],
      sourceAmounts: [
        { customer: "Acme Foods", balance: 100 },
        { customer: "Beta Shop", balance: 250 },
      ],
      removedCustomerIds: [],
      posted: new Map(),
      errorItemCustomerKeys: ["Beta Shop"],
      moneySinceCutover: [],
    });
    const lines = renderDryRunText(plan, "Acme Test Co").split("\n");
    expect(lines[1]).toBe("Will post: 1 invoices ($100.00) for 1 customers.");
    expect(lines[3]).toBe("Held: 1 customers (0 items, $250.00). Held customers are not posted.");
    expect(lines[4]).toBe(
      "Beta Shop: An item for this customer has an error in the file. Fix the file, then upload again.",
    );
  });

  it("the CSV has one row per item, with its state and its customer's hold, formula-safe", () => {
    const lines = renderDryRunCsv({
      ...PLAN,
      customers: [{ ...PLAN.customers[0], sourceCustomerKeys: ["=Acme"] }, PLAN.customers[2]],
    }).split("\r\n");
    expect(lines[0]).toBe("Customer,Marker,Kind,Number,Date,Due,Amount,State,Held");
    expect(lines[1]).toBe(
      "'=Acme,QUICKBOOKS:untyped+:INV-1,INVOICE,INV-1,2026-10-01,2026-11-01,12.34,WILL_POST,",
    );
    expect(lines[2]).toBe(
      "'=Acme,QUICKBOOKS:untyped-:CM-2,CREDIT,CM-2,2026-10-01,2026-11-01,5.00,WILL_POST,",
    );
    expect(lines[3]).toBe(
      "Beta Shop,QUICKBOOKS:untyped+:INV-4,INVOICE,INV-4,2026-10-01,2026-11-01,150.00,WILL_POST,TOTALS_DIFFER",
    );
  });
});
