import {
  followUpOrder,
  followUpWorklist,
  reviewOrder,
  REVIEW_KINDS,
  type ReviewState,
} from "./follow-up-worklist";

/**
 * W-1490 PR-A1 (Amendment 1): the worklist reads through readReceivables and orders in a pure function. These rows are
 * the receivables reader's own SQL shape, on a recording fake of the SQL client.
 */
const NOW = new Date("2026-12-05T15:00:00.000Z"); // the tenant day is 2026-12-05 (UTC)
const sqlRow = (over: Record<string, unknown> = {}) => ({
  id: "i1",
  invoiceNumber: "INV-1",
  customerId: "c1",
  status: "SENT",
  orderStatus: null,
  total: "100.00",
  confirmedPaid: "40.00",
  dueDate: new Date("2026-11-25T00:00:00.000Z"),
  issueDate: new Date("2026-11-01T00:00:00.000Z"),
  sentAt: new Date("2026-11-01T00:00:00.000Z"),
  depositPercent: null,
  depositDueDate: null,
  expectedPaymentMethod: null,
  ...over,
});
const dueDaysAgo = (days: number) => new Date(Date.UTC(2026, 11, 5) - days * 86_400_000);

const harness = (rows: unknown[], batch: unknown = 10) => {
  const $queryRaw = jest
    .fn()
    .mockResolvedValueOnce(rows) // the receivables statement
    .mockResolvedValue([{ id: "c1", businessName: "Acme Market" }]); // the page's customer names
  const resolve = jest.fn().mockResolvedValue(batch);
  return {
    $queryRaw,
    resolve,
    deps: { db: { $queryRaw, $executeRaw: jest.fn() }, policies: { resolve }, tenantContext: null },
  };
};

describe("followUpWorklist", () => {
  it("maps rows: confirmed balance, overdue days from the tenant day on the server, the customer's name", async () => {
    const h = harness([sqlRow({ total: "100.005", confirmedPaid: "40" })]);
    const page = await followUpWorklist(h.deps, "t1", { now: NOW });
    expect(page.rows[0]).toMatchObject({
      invoiceId: "i1",
      customerName: "Acme Market",
      dueDate: "2026-11-25",
      balanceDue: 60.01,
      daysOverdue: 10,
    });
  });

  it("carries the page's PENDING payments beside the balance, never subtracted", async () => {
    const h = harness([sqlRow()]);
    h.$queryRaw.mockReset();
    h.$queryRaw
      .mockResolvedValueOnce([sqlRow()])
      .mockResolvedValueOnce([]) // the promises on file
      .mockResolvedValueOnce([]) // the latest review touches
      .mockResolvedValueOnce([]) // the collectors
      .mockResolvedValueOnce([{ id: "c1", businessName: "Acme Market" }])
      .mockResolvedValueOnce([
        { invoiceId: "i1", amount: "25.50", status: "PENDING" },
        { invoiceId: "i1", amount: "10", status: "PENDING" },
      ])
      .mockResolvedValueOnce([]); // the last contacts
    const page = await followUpWorklist(h.deps, "t1", { now: NOW });
    expect(page.rows[0]).toMatchObject({ balanceDue: 60, pendingAmount: 35.5 });
  });

  it("an invoice with no pending payment reads 0", async () => {
    const page = await followUpWorklist(harness([sqlRow()]).deps, "t1", { now: NOW });
    expect(page.rows[0].pendingAmount).toBe(0);
  });

  it("keeps only overdue invoices that still owe", async () => {
    const h = harness([
      sqlRow({ id: "ok" }),
      sqlRow({ id: "covered", total: "100.00", confirmedPaid: "100.00" }),
      sqlRow({ id: "notYet", dueDate: new Date("2026-12-05T00:00:00.000Z") }),
      sqlRow({ id: "noDue", dueDate: null }),
    ]);
    const page = await followUpWorklist(h.deps, "t1", { now: NOW });
    expect(page.rows.map((r) => r.invoiceId)).toEqual(["ok"]);
  });

  it("resolves the daily batch from invoicing.followUpDailyBatch and says when more rows follow", async () => {
    const h = harness([sqlRow(), sqlRow({ id: "i2" }), sqlRow({ id: "i3" })], 5);
    const page = await followUpWorklist(h.deps, "t1", { now: NOW, limit: 2 });
    expect(h.resolve).toHaveBeenCalledWith("t1", "invoicing.followUpDailyBatch");
    expect(page.batch).toBe(5);
    expect(page.rows).toHaveLength(2);
    expect(page.hasMore).toBe(true);
    const second = await followUpWorklist(harness([sqlRow(), sqlRow({ id: "i2" })]).deps, "t1", {
      now: NOW,
      limit: 2,
    });
    expect(second.hasMore).toBe(false);
  });

  it("a page defaults to the batch, an unknown policy value falls back to 10, and a page caps at 50", async () => {
    const many = Array.from({ length: 60 }, (_, n) =>
      sqlRow({ id: `i${String(n).padStart(2, "0")}` }),
    );
    const dflt = await followUpWorklist(harness(many, 7).deps, "t1", { now: NOW });
    expect(dflt.batch).toBe(10);
    expect(dflt.rows).toHaveLength(10);
    const capped = await followUpWorklist(harness(many).deps, "t1", { now: NOW, limit: 5000 });
    expect(capped.rows).toHaveLength(50);
  });

  it("refuses an unscoped read", async () => {
    await expect(followUpWorklist(harness([]).deps, "")).rejects.toThrow(/tenant/);
  });

  it("is read only: it never calls the write client", async () => {
    const h = harness([sqlRow()]);
    await followUpWorklist(h.deps, "t1", { now: NOW });
    expect(h.deps.db.$executeRaw).not.toHaveBeenCalled();
  });
});

describe("the chase order", () => {
  // Day 89, 90 and 91 pin the edge: 90 is still 61-90 (agingBucketOf), only 91 is over 90. 30/31 and 60/61 likewise.
  const orderOf = async (specs: Array<[string, number, string]>) => {
    const h = harness(
      specs.map(([id, days, total]) =>
        sqlRow({ id, total, confirmedPaid: "0", dueDate: dueDaysAgo(days) }),
      ),
    );
    const page = await followUpWorklist(h.deps, "t1", { now: NOW, limit: 50 });
    return page.rows.map((r) => r.invoiceId);
  };

  it("day 91 is the top bucket, 90 and 89 sit in 61-90 and order by balance", async () => {
    expect(
      await orderOf([
        ["d89", 89, "300"],
        ["d90", 90, "500"],
        ["d91", 91, "100"],
      ]),
    ).toEqual(["d91", "d90", "d89"]);
  });

  it("the other edges: 61 is 61-90, 60 and 31 are 31-60, 30 is 1-30", async () => {
    expect(
      await orderOf([
        ["d30", 30, "900"],
        ["d31", 31, "100"],
        ["d60", 60, "200"],
        ["d61", 61, "50"],
      ]),
    ).toEqual(["d61", "d60", "d31", "d30"]);
  });

  it("within a bucket: higher balance, then older due date, then id", () => {
    const base = {
      kind: "OWED",
      bucket: "b1",
      daysPastDue: 5,
      balance: 100,
      dueDate: new Date("2026-11-30T00:00:00.000Z"),
    };
    const rows = [
      { ...base, invoiceId: "b" },
      { ...base, invoiceId: "a" },
      { ...base, invoiceId: "old", dueDate: new Date("2026-11-20T00:00:00.000Z") },
      { ...base, invoiceId: "big", balance: 500 },
    ] as never[];
    expect(followUpOrder(rows).map((r) => r.invoiceId)).toEqual(["big", "old", "a", "b"]);
  });
});

describe("review order (W-2355)", () => {
  const row = (invoiceId: string, balance: number) =>
    ({
      invoiceId,
      kind: "OWED",
      bucket: "b1",
      daysPastDue: 5,
      balance,
      dueDate: new Date("2026-11-30T00:00:00.000Z"),
    }) as never;
  const state = (over: Partial<ReviewState> = {}): ReviewState => ({
    touchAt: null,
    snoozedThrough: null,
    lastAt: null,
    ...over,
  });
  const T = (iso: string) => new Date(iso);
  const run = (rows: never[], review: Record<string, ReviewState>) =>
    reviewOrder(rows, new Map(Object.entries(review)), "2026-12-18").map((r) => r.invoiceId);

  it("review tiers: back today, never checked, oldest check first", () => {
    // chase order (balance): c1, c3, c2, back
    const rows = [row("c1", 900), row("c3", 500), row("never", 100), row("back", 50)] as never[];
    expect(
      run(rows, {
        c1: state({ touchAt: T("2026-12-17T10:00:00Z") }),
        c3: state({ touchAt: T("2026-12-15T10:00:00Z") }),
        back: state({
          touchAt: T("2026-12-10T10:00:00Z"),
          lastAt: T("2026-12-10T10:00:00Z"),
          snoozedThrough: "2026-12-17",
        }),
      }),
    ).toEqual(["back", "never", "c3", "c1"]);
  });

  it("inside a tier the chase order stands (guard)", () => {
    const rows = [row("big", 500), row("a", 100), row("b", 100)] as never[];
    expect(run(rows, {})).toEqual(["big", "a", "b"]);
  });

  it("bring back on the day the snooze was set is back today, first", () => {
    const at = T("2026-12-18T09:00:00Z");
    const rows = [row("never", 900), row("same", 10)] as never[];
    expect(
      run(rows, { same: state({ touchAt: at, lastAt: at, snoozedThrough: "2026-12-17" }) }),
    ).toEqual(["same", "never"]);
  });

  it("a touch after the hold was set ends back today", () => {
    const rows = [row("touched", 10), row("never", 5)] as never[];
    expect(
      run(rows, {
        touched: state({
          touchAt: T("2026-12-16T10:00:00Z"),
          lastAt: T("2026-12-10T10:00:00Z"),
          snoozedThrough: "2026-12-12",
        }),
      }),
    ).toEqual(["never", "touched"]);
  });

  it("back-today rows sort by the day they came back, soonest first", () => {
    const at = T("2026-12-10T10:00:00Z");
    const rows = [row("later", 900), row("earlier", 10)] as never[];
    expect(
      run(rows, {
        later: state({ touchAt: at, lastAt: at, snoozedThrough: "2026-12-17" }),
        earlier: state({ touchAt: at, lastAt: at, snoozedThrough: "2026-12-12" }),
      }),
    ).toEqual(["earlier", "later"]);
  });

  it("REVIEW_KINDS is the five checks and nothing else", () => {
    expect([...REVIEW_KINDS]).toEqual([
      "ANSWER",
      "CONTACT",
      "PROMISE",
      "DISPUTE_OPENED",
      "DISPUTE_RESOLVED",
    ]);
  });
});
