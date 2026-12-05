import {
  ACCOUNT_STRIP_FAILED_COPY,
  accountStripView,
  type AccountStripInput,
} from "../lib/order-account-strip";

/**
 * Mobile New order account strip (mirrors web CustomerAccountStrip): what the picked customer owes. It informs and never
 * blocks; every figure is the server's; a failed read says so and never shows $0; no customer renders nothing.
 */
const ready = <T>(data: T) => ({ state: "ready" as const, data });
const inv = (id: string, unpaid: number, daysLate = 0) => ({
  id,
  invoiceNumber: `INV-${id}`,
  unpaid,
  daysLate,
});
const base = (over: Partial<AccountStripInput> = {}): AccountStripInput => ({
  customerId: "acme-1",
  account: ready({ openBalance: 125.5, rows: [] }),
  ...over,
});

describe("accountStripView", () => {
  it("renders nothing without a customer", () => {
    expect(accountStripView(base({ customerId: null }))).toEqual({ kind: "hidden" });
  });

  it("a failed read shows the failed copy, never $0", () => {
    const v = accountStripView(base({ account: { state: "failed" } }));
    expect(v).toEqual({ kind: "failed", line: ACCOUNT_STRIP_FAILED_COPY });
    expect(ACCOUNT_STRIP_FAILED_COPY).toBe("Couldn't load account info");
  });

  it("a loading read shows a checking state, not an amount", () => {
    const v = accountStripView(base({ account: { state: "loading" } }));
    expect(v).toEqual({ kind: "loading", line: "Checking account…" });
  });

  it("nothing owed and no open invoices says so", () => {
    const v = accountStripView(base({ account: ready({ openBalance: 0, rows: [] }) }));
    expect(v).toMatchObject({ kind: "ready", line: "No open invoices", expandable: false });
  });

  it("an opening balance with no open invoice shows the amount alone, nothing to expand", () => {
    const v = accountStripView(base());
    expect(v).toMatchObject({ kind: "ready", line: "Owes $125.50", expandable: false, rows: [] });
  });

  it("collapsed line: owes, open count, oldest overdue days (the server's daysLate)", () => {
    const v = accountStripView(
      base({
        account: ready({
          openBalance: 1234.5,
          rows: [inv("1", 1000, 22), inv("2", 234.5, 0)],
        }),
      }),
    );
    expect(v).toMatchObject({
      kind: "ready",
      tone: "warn",
      line: "Owes $1,234.50 · 2 open · oldest 22 days overdue",
      expandable: true,
    });
  });

  it("rows keep the statement's order (oldest first) with days overdue", () => {
    const v = accountStripView(
      base({
        account: ready({ openBalance: 125.25, rows: [inv("a", 75.25, 22), inv("b", 50, 0)] }),
      }),
    );
    if (v.kind !== "ready") throw new Error("expected ready");
    expect(v.rows.map((r) => r.id)).toEqual(["a", "b"]);
    expect(v.rows[0].label).toBe("INV-a · $75.25 due · 22 days overdue");
    expect(v.rows[1].label).toBe("INV-b · $50.00 due");
  });

  it("a single overdue day is singular", () => {
    const v = accountStripView(
      base({ account: ready({ openBalance: 10, rows: [inv("1", 10, 1)] }) }),
    );
    expect(v).toMatchObject({ line: expect.stringContaining("oldest 1 day overdue") });
  });

  it("neutral tone when nothing is overdue", () => {
    const v = accountStripView(
      base({ account: ready({ openBalance: 20, rows: [inv("1", 10), inv("2", 10)] }) }),
    );
    if (v.kind !== "ready") throw new Error("expected ready");
    expect(v.tone).toBe("neutral");
    expect(v.line).toBe("Owes $20.00 · 2 open");
  });
});

/**
 * B1587: the strip's figure, rows, open count and overdue part come from ONE account statement read, so they agree by
 * construction. A delivered, unsent DRAFT is owed, so it is a row ("Not sent yet") and is never overdue.
 */
describe("accountStripView reads one statement (B1587)", () => {
  const row = (id: string, unpaid: number, daysLate: number, notSentYet = false) => ({
    id,
    invoiceNumber: `INV-${id}`,
    unpaid,
    daysLate,
    ...(notSentYet ? { notSentYet: true } : {}),
  });
  const stmt = (openBalance: number, rows: ReturnType<typeof row>[]) => ({
    customerId: "acme-1",
    account: ready({ openBalance, rows }),
  });

  it("REG-B1587 a sent invoice and an unsent draft: Owes, open count and rows all agree", () => {
    const v = accountStripView(stmt(150, [row("1", 100, 0), row("2", 50, 0, true)]));
    if (v.kind !== "ready") throw new Error("expected ready");
    expect(v.line).toBe("Owes $150.00 · 2 open");
    expect(v.tone).toBe("neutral");
    expect(v.expandable).toBe(true);
    expect(v.rows).toEqual([
      { id: "1", label: "INV-1 · $100.00 due" },
      { id: "2", label: "INV-2 · $50.00 due · Not sent yet" },
    ]);
  });

  it("REG-B1587 overdue and the oldest days are the server's daysLate; an unsent draft is never overdue", () => {
    const v = accountStripView(
      stmt(350, [row("1", 100, 12), row("2", 100, 3), row("3", 100, 0), row("4", 50, 0, true)]),
    );
    if (v.kind !== "ready") throw new Error("expected ready");
    expect(v.line).toBe("Owes $350.00 · 4 open · oldest 12 days overdue");
    expect(v.tone).toBe("warn");
    expect(v.rows[0].label).toBe("INV-1 · $100.00 due · 12 days overdue");
    expect(v.rows[3].label).toBe("INV-4 · $50.00 due · Not sent yet");
  });

  it("REG-B1587 the statement is not paged: every open row is listed, no 'more on the statement' note", () => {
    const many = Array.from({ length: 120 }, (_, i) => row(String(i), 1, 0));
    const v = accountStripView(stmt(120, many));
    if (v.kind !== "ready") throw new Error("expected ready");
    expect(v.line).toBe("Owes $120.00 · 120 open");
    expect(v.rows).toHaveLength(120);
  });

  it("REG-B1587 a failed or loading statement read shows the failed or checking copy, never $0", () => {
    expect(
      accountStripView({
        customerId: "acme-1",
        account: { state: "failed" },
      }),
    ).toEqual({ kind: "failed", line: ACCOUNT_STRIP_FAILED_COPY });
    expect(
      accountStripView({
        customerId: "acme-1",
        account: { state: "loading" },
      }),
    ).toEqual({ kind: "loading", line: "Checking account…" });
  });
});
