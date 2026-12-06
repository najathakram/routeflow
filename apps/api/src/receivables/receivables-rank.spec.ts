import { oldestOverdue, topOwers } from "./receivables-rank";
import type { ReceivableRow } from "./receivables-reader";

const totals = (owed: number, overdue = 0, delivered = 0) => ({
  owed,
  overdue,
  deliveredNotInvoiced: delivered,
  openBalance: owed + delivered,
});

const row = (id: string, customerId: string, balance: number, daysPastDue: number, kind = "OWED") =>
  ({
    invoiceId: id,
    invoiceNumber: `INV-${id}`,
    customerId,
    kind,
    balance,
    daysPastDue,
    dueDate: new Date("2026-01-01T00:00:00Z"),
  }) as unknown as ReceivableRow;

describe("topOwers", () => {
  it("ranks by owed descending, skips nothing-owed customers, ties by id, and caps the list", () => {
    const out = topOwers(
      {
        c: totals(10),
        a: totals(50, 20),
        b: totals(50, 5),
        z: totals(0, 0, 99),
      },
      2,
    );
    expect(out.map((r) => r.customerId)).toEqual(["a", "b"]);
    expect(out[0]).toEqual({ customerId: "a", owed: 50, overdue: 20, deliveredNotInvoiced: 0 });
  });

  it("returns an empty list for no customers", () => {
    expect(topOwers({})).toEqual([]);
  });
});

describe("oldestOverdue", () => {
  it("keeps only owed, overdue, positive rows; oldest first, then bigger balance, then id", () => {
    const out = oldestOverdue(
      [
        row("1", "a", 10, 5),
        row("2", "a", 10, 90),
        row("3", "b", 40, 90),
        row("4", "b", 5, 0),
        row("5", "b", 5, 30, "DELIVERED_NOT_INVOICED"),
        row("6", "b", 0, 60),
      ],
      3,
    );
    expect(out.map((r) => r.invoiceId)).toEqual(["3", "2", "1"]);
    expect(out[0]).toMatchObject({ customerId: "b", balance: 40, daysPastDue: 90 });
  });
});
