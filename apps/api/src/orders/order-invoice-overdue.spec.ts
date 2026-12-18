import { readFileSync } from "fs";
import { join } from "path";
import { ORDER_INVOICES_SELECT } from "./order-payment-credit-notes";
import { attachOrderInvoiceOverdue } from "./order-invoice-overdue";

/**
 * W-1995: the staff order card reads each invoice's `dueDate`, `balanceDue` and `isOverdue` from the server's one rule
 * (classifyInvoiceBalance + overdueCutoff in the tenant zone). Staff only, failing closed; advisory (a failing read
 * leaves the fields out); the buyer-shared ORDER_INVOICES_SELECT is never widened.
 */
const NOW = new Date("2026-12-18T12:00:00Z");
const row = (over: Record<string, unknown> = {}) => ({
  id: "i1",
  status: "SENT",
  total: 100,
  dueDate: new Date("2026-12-10T00:00:00Z"),
  payments: [],
  ...over,
});
const db = (rows: unknown[]) => ({ invoice: { findMany: jest.fn().mockResolvedValue(rows) } });
const order = (ids = ["i1"]) =>
  ({ id: "o1", invoices: ids.map((id) => ({ id })) }) as {
    id: string;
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

  it("PARTIAL past due with a balance is overdue; paid down to 0 is not (server wins over the stored word)", async () => {
    const o = order(["i1", "i2"]);
    await run(
      db([
        row({ status: "PARTIAL", payments: [{ amount: 40, status: "PAID", method: "CASH" }] }),
        row({
          id: "i2",
          status: "OVERDUE",
          payments: [{ amount: 100, status: "PAID", method: "CASH" }],
        }),
      ]),
      o,
    );
    expect(o.invoices[0]).toMatchObject({ balanceDue: 60, isOverdue: true });
    expect(o.invoices[1]).toMatchObject({ balanceDue: 0, isOverdue: false });
  });

  it.each(["PAID", "VOID", "WRITTEN_OFF", "DRAFT"])("%s is never overdue", async (status) => {
    const o = order();
    await run(db([row({ status })]), o);
    expect(o.invoices[0].isOverdue).toBe(false);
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
    expect(d.invoice.findMany).not.toHaveBeenCalled();
  });

  it("a failing read leaves the fields out, warns and does not throw", async () => {
    const d = { invoice: { findMany: jest.fn().mockRejectedValue(new Error("boom")) } };
    const o = order();
    await expect(run(d, o)).resolves.toBeUndefined();
    expect("isOverdue" in o.invoices[0]).toBe(false);
  });

  it("an order with no invoices runs no query", async () => {
    const d = db([]);
    await run(d, order([]));
    expect(d.invoice.findMany).not.toHaveBeenCalled();
  });
});

describe("the order detail wires it", () => {
  it("order-find-one.ts calls attachOrderInvoiceOverdue", () => {
    const text = readFileSync(join(__dirname, "order-find-one.ts"), "utf8");
    expect(text).toMatch(/attachOrderInvoiceOverdue\(/);
  });
});
