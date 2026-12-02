import {
  ACCOUNT_STRIP_FAILED_COPY,
  accountStripView,
  todayInZone,
  type AccountStripInput,
} from "../lib/order-account-strip";

/**
 * Mobile New order account strip (mirrors web CustomerAccountStrip): what the picked customer owes. It informs and never
 * blocks; every figure is the server's; a failed read says so and never shows $0; no customer renders nothing.
 */
const ready = <T>(data: T) => ({ state: "ready" as const, data });
const inv = (id: string, issueDate: string, dueDate: string, balanceDue: number) => ({
  id,
  invoiceNumber: `INV-${id}`,
  issueDate,
  dueDate,
  balanceDue,
  createdAt: `${issueDate}T00:00:00Z`,
});
const base = (over: Partial<AccountStripInput> = {}): AccountStripInput => ({
  customerId: "acme-1",
  owed: ready(125.5),
  open: ready({ rows: [], total: 0 }),
  overdue: ready({ total: 0, oldestDueDate: null }),
  today: "2026-11-22",
  ...over,
});

describe("accountStripView", () => {
  it("renders nothing without a customer", () => {
    expect(accountStripView(base({ customerId: null }))).toEqual({ kind: "hidden" });
  });

  it("a failed read shows the failed copy, never $0", () => {
    const v = accountStripView(base({ owed: { state: "failed" } }));
    expect(v).toEqual({ kind: "failed", line: ACCOUNT_STRIP_FAILED_COPY });
    expect(ACCOUNT_STRIP_FAILED_COPY).toBe("Couldn't load account info");
    expect(accountStripView(base({ open: { state: "failed" } })).kind).toBe("failed");
    expect(accountStripView(base({ overdue: { state: "failed" } })).kind).toBe("failed");
  });

  it("a loading read shows a checking state, not an amount", () => {
    const v = accountStripView(base({ owed: { state: "loading" } }));
    expect(v).toEqual({ kind: "loading", line: "Checking account…" });
  });

  it("nothing owed and no open invoices says so", () => {
    const v = accountStripView(base({ owed: ready(0) }));
    expect(v).toMatchObject({ kind: "ready", line: "No open invoices", expandable: false });
  });

  it("collapsed line: owes, open count, oldest overdue days (server counts)", () => {
    const v = accountStripView(
      base({
        owed: ready(1234.5),
        open: ready({
          rows: [
            inv("1", "2026-10-01", "2026-10-31", 1000),
            inv("2", "2026-11-10", "2026-12-10", 234.5),
          ],
          total: 2,
        }),
        overdue: ready({ total: 1, oldestDueDate: "2026-10-31T00:00:00.000Z" }),
      }),
    );
    expect(v).toMatchObject({
      kind: "ready",
      tone: "warn",
      line: "Owes $1,234.50 · 2 open · oldest 22 days overdue",
      expandable: true,
    });
  });

  it("rows are oldest issue date first, zero balances dropped, with days overdue", () => {
    const v = accountStripView(
      base({
        open: ready({
          rows: [
            inv("b", "2026-11-10", "2026-12-10", 50),
            inv("a", "2026-10-01", "2026-10-31", 75.25),
            inv("z", "2026-09-01", "2026-09-30", 0),
          ],
          total: 3,
        }),
      }),
    );
    if (v.kind !== "ready") throw new Error("expected ready");
    expect(v.rows.map((r) => r.id)).toEqual(["a", "b"]);
    expect(v.rows[0].label).toBe("INV-a · $75.25 due · 22 days overdue");
    expect(v.rows[1].label).toBe("INV-b · $50.00 due");
  });

  it("a single overdue day is singular; no zone drops the day count, not the strip", () => {
    const one = accountStripView(
      base({ overdue: ready({ total: 1, oldestDueDate: "2026-11-21T00:00:00.000Z" }) }),
    );
    expect(one).toMatchObject({ line: expect.stringContaining("oldest 1 day overdue") });
    const noZone = accountStripView(
      base({
        today: null,
        overdue: ready({ total: 3, oldestDueDate: "2026-11-01T00:00:00.000Z" }),
      }),
    );
    expect(noZone).toMatchObject({ kind: "ready", line: expect.stringContaining("3 overdue") });
  });

  it("neutral tone when nothing is overdue; truncation note uses the server total", () => {
    const rows = Array.from({ length: 2 }, (_, i) =>
      inv(String(i), "2026-11-01", "2026-12-01", 10),
    );
    const v = accountStripView(base({ open: ready({ rows, total: 7 }) }));
    if (v.kind !== "ready") throw new Error("expected ready");
    expect(v.tone).toBe("neutral");
    expect(v.line).toContain("7 open");
    expect(v.moreCount).toBe(5);
  });
});

describe("todayInZone", () => {
  it("reads the calendar day in the business zone, not the device zone", () => {
    const now = new Date("2026-11-22T03:00:00Z");
    expect(todayInZone("America/Los_Angeles", now)).toBe("2026-11-21");
    expect(todayInZone("UTC", now)).toBe("2026-11-22");
  });
});
