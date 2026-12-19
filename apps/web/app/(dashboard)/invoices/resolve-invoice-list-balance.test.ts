import { resolveInvoiceListBalance, resolveInvoiceListBalanceTone } from "./invoice-list-balance";
import type { Invoice, InvoicePayment } from "@/lib/api/invoices";

function payment(overrides: Partial<InvoicePayment>): InvoicePayment {
  return {
    id: "pay-1",
    amount: 0,
    method: "CASH",
    status: "PAID",
    createdAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  } as InvoicePayment;
}

function invoice(
  overrides: Partial<Invoice>,
): Pick<
  Invoice,
  "total" | "balanceDue" | "paidAmount" | "creditApplied" | "advanceApplied" | "payments"
> {
  return { total: 870, payments: [], ...overrides };
}

describe("resolveInvoiceListBalance (B421)", () => {
  it("REG-B421 (worst instance): a credit-note application no longer collapses the balance to 0", () => {
    // Before the fix, `paid` summed EVERY payment row with no status or
    // method filter at all -- a $638 CREDIT_NOTE row alone made an $870
    // invoice look fully paid off. It should still owe $232.
    const inv = invoice({
      payments: [payment({ amount: 638, method: "CREDIT_NOTE" })],
    });
    expect(resolveInvoiceListBalance(inv)).toBe(232);
  });

  it("REG-B421: an ADVANCE application reduces the balance the same way, never counted as cash", () => {
    const inv = invoice({
      payments: [payment({ amount: 100, method: "ADVANCE" })],
    });
    expect(resolveInvoiceListBalance(inv)).toBe(770);
  });

  it("REG-B421: a DRAFT payment is never counted toward the balance (the old bug had no status filter)", () => {
    const inv = invoice({
      payments: [payment({ amount: 500, method: "CASH", status: "DRAFT" })],
    });
    expect(resolveInvoiceListBalance(inv)).toBe(870);
  });

  it("REG-B421: a VOID payment is never counted toward the balance", () => {
    const inv = invoice({
      payments: [payment({ amount: 500, method: "CASH", status: "VOID" })],
    });
    expect(resolveInvoiceListBalance(inv)).toBe(870);
  });

  it("prefers the server's own balanceDue when present, ignoring payments entirely", () => {
    const inv = invoice({
      balanceDue: 50,
      payments: [payment({ amount: 999999, method: "CASH" })],
    });
    expect(resolveInvoiceListBalance(inv)).toBe(50);
  });

  it("a real cash payment still reduces the balance normally", () => {
    const inv = invoice({
      payments: [payment({ amount: 232, method: "CASH" })],
    });
    expect(resolveInvoiceListBalance(inv)).toBe(638);
  });

  it("never goes negative", () => {
    const inv = invoice({
      total: 100,
      payments: [payment({ amount: 150, method: "CASH" })],
    });
    expect(resolveInvoiceListBalance(inv)).toBe(0);
  });
});

describe("resolveInvoiceListBalanceTone (UXG-R10-A1 D3)", () => {
  const PAST = "2020-01-05T00:00:00.000Z";
  const FUTURE = "2099-01-05T00:00:00.000Z";
  const base = { total: 100, payments: [] };
  it.each([
    ["sent, not due", { status: "SENT", balanceDue: 40, dueDate: FUTURE }, "default"],
    ["draft", { status: "DRAFT", balanceDue: 40, dueDate: FUTURE }, "default"],
    ["paid", { status: "PAID", balanceDue: 0, dueDate: PAST }, "default"],
    ["overdue", { status: "OVERDUE", balanceDue: 40, dueDate: PAST }, "danger"],
    ["partly paid and overdue", { status: "PARTIAL", balanceDue: 20, dueDate: PAST }, "danger"],
    ["sent, past due", { status: "SENT", balanceDue: 40, dueDate: PAST }, "default"],
    ["void", { status: "VOID", balanceDue: 40, dueDate: PAST }, "default"],
    [
      "written off with a balance",
      { status: "WRITTEN_OFF", balanceDue: 40, dueDate: PAST },
      "default",
    ],
  ])("%s -> %s", (_n, inv, tone) => {
    expect(resolveInvoiceListBalanceTone({ ...base, ...inv } as never)).toBe(tone);
  });
  // B1681 / W-1578: when the server sent isOverdue it decides; the page's own rule is only the old-payload fallback.
  it.each([
    [
      "sent, past due, server says overdue",
      { status: "SENT", isOverdue: true, dueDate: PAST },
      "danger",
    ],
    [
      "sent, due today in the tenant zone",
      { status: "SENT", isOverdue: false, dueDate: PAST },
      "default",
    ],
    [
      "stored overdue, server says no",
      { status: "OVERDUE", isOverdue: false, dueDate: PAST },
      "default",
    ],
    [
      "partly paid, server says overdue",
      { status: "PARTIAL", isOverdue: true, dueDate: PAST },
      "danger",
    ],
    [
      "no balance left, server says overdue",
      { status: "SENT", isOverdue: true, balanceDue: 0, dueDate: PAST },
      "default",
    ],
  ])("isOverdue present: %s -> %s", (_n, inv, tone) => {
    expect(resolveInvoiceListBalanceTone({ ...base, balanceDue: 40, ...inv } as never)).toBe(tone);
  });
  it("partly paid and not yet due stays default", () => {
    expect(
      resolveInvoiceListBalanceTone({
        ...base,
        status: "PARTIAL",
        balanceDue: 20,
        dueDate: FUTURE,
      } as never),
    ).toBe("default");
  });
});
