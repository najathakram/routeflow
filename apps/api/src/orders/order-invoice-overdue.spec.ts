import { readFileSync } from "fs";
import { join } from "path";
import { ORDER_INVOICES_SELECT } from "./order-payment-credit-notes";
import { attachOrderInvoiceOverdue } from "./order-invoice-overdue";

/**
 * W-1995: the staff order card reads each invoice's `dueDate`, `balanceDue` and `isOverdue` from the server's one rule
 * (classifyInvoiceBalance + overdueCutoff in the tenant zone), through THE receivables reader (no invoice read of its
 * own). Staff only, failing closed; advisory (a failing read leaves the fields out); the buyer-shared
 * ORDER_INVOICES_SELECT is never widened.
 */
const NOW = new Date("2026-12-18T12:00:00Z");
const row = (over: Record<string, unknown> = {}) => ({
  id: "i1",
  invoiceNumber: "INV-1",
  customerId: "c1",
  status: "SENT",
  orderStatus: null,
  orderId: "o1",
  total: "100.00",
  confirmedPaid: "0",
  dueDate: new Date("2026-12-10T00:00:00Z"),
  issueDate: new Date("2026-12-01T00:00:00Z"),
  sentAt: null,
  depositPercent: null,
  depositDueDate: null,
  expectedPaymentMethod: null,
  ...over,
});
const db = (rows: unknown[]) => ({
  $queryRaw: jest.fn().mockResolvedValue(rows),
  $executeRaw: jest.fn(),
  getTenantId: () => "t1",
});
const order = (ids = ["i1"]) =>
  ({ id: "o1", customerId: "c1", invoices: ids.map((id) => ({ id })) }) as {
    id: string;
    customerId: string;
    invoices: Array<{ id: string; dueDate?: unknown; balanceDue?: number; isOverdue?: boolean }>;
  };
const staff = { role: "OPERATOR", type: "STAFF" } as never;
const utc = async () => "UTC";
const run = (d: unknown, o: unknown, user: unknown = staff, zone = utc) =>
  attachOrderInvoiceOverdue(d as never, o as never, user as never, zone, NOW);

describe("ORDER_INVOICES_SELECT (shared with the buyer read)", () => {
  it("master gives the order card no due day, balance or overdue flag, and stays that way", () => {
    const keys = Object.keys(ORDER_INVOICES_SELECT);
    expect(keys).not.toContain("dueDate");
    expect(keys).not.toContain("balanceDue");
    expect(keys).not.toContain("isOverdue");
  });
});

describe("attachOrderInvoiceOverdue", () => {
  it("SENT past its due day with a balance reads isOverdue with dueDate and balanceDue", async () => {
    const o = order();
    await run(db([row()]), o);
    expect(o.invoices[0]).toMatchObject({ balanceDue: 100, isOverdue: true });
    expect(o.invoices[0].dueDate).toEqual(new Date("2026-12-10T00:00:00Z"));
  });

  it("due today in the tenant zone is not overdue even when UTC is already tomorrow", async () => {
    const o = order();
    // 2026-12-19T03:00Z is still Dec 18 in Los Angeles; the invoice is due Dec 18.
    await attachOrderInvoiceOverdue(
      db([row({ dueDate: new Date("2026-12-18T00:00:00Z") })]) as never,
      o as never,
      staff,
      async () => "America/Los_Angeles",
      new Date("2026-12-19T03:00:00Z"),
    );
    expect(o.invoices[0].isOverdue).toBe(false);
  });

  it("PARTIAL past due with a balance is overdue; one the reader no longer returns (paid to 0) is not", async () => {
    const o = order(["i1", "i2"]);
    await run(db([row({ status: "PARTIAL", confirmedPaid: "40" })]), o);
    expect(o.invoices[0]).toMatchObject({ balanceDue: 60, isOverdue: true });
    expect(o.invoices[1]).toMatchObject({ balanceDue: 0, isOverdue: false });
  });

  it("a DRAFT is never overdue", async () => {
    const o = order();
    await run(db([row({ status: "DRAFT" })]), o);
    expect(o.invoices[0].isOverdue).toBe(false);
  });

  it("settled invoices (PAID, VOID, WRITTEN_OFF are not returned by the reader) read 0 and not overdue", async () => {
    const o = order();
    await run(db([]), o);
    expect(o.invoices[0]).toMatchObject({ balanceDue: 0, isOverdue: false });
  });

  it("the figures are one statement narrowed to the order's customer, plus one emailed read (W-3600)", async () => {
    const d = db([row()]);
    await run(d, order());
    expect(d.$queryRaw).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(d.$queryRaw.mock.calls[0][0])).toContain("c1");
    expect(JSON.stringify(d.$queryRaw.mock.calls[1][0])).toContain("invoice.emailed");
  });

  it.each([
    ["a customer", { role: "CUSTOMER" }],
    ["a driver", { role: "DRIVER" }],
    ["a buyer pseudo-user wearing OPERATOR", { role: "OPERATOR", type: "BUYER" }],
  ])("%s gets no field and no query", async (_n, user) => {
    const d = db([row()]);
    const o = order();
    await run(d, o, user);
    expect("isOverdue" in o.invoices[0]).toBe(false);
    expect(d.$queryRaw).not.toHaveBeenCalled();
  });

  it("a failing read leaves the fields out, warns and does not throw", async () => {
    const d = { ...db([]), $queryRaw: jest.fn().mockRejectedValue(new Error("boom")) };
    const o = order();
    await expect(run(d, o)).resolves.toBeUndefined();
    expect("isOverdue" in o.invoices[0]).toBe(false);
  });

  it("an order with no invoices runs no query", async () => {
    const d = db([]);
    await run(d, order([]));
    expect(d.$queryRaw).not.toHaveBeenCalled();
  });
});

describe("the order detail wires it", () => {
  it("order-find-one.ts calls attachOrderInvoiceOverdue", () => {
    const text = readFileSync(join(__dirname, "order-find-one.ts"), "utf8");
    expect(text).toMatch(/attachOrderInvoiceOverdue\(/);
  });
});
