/**
 * W-1469 H-3p (owner, Q4b: "Hide voids from customers"): a customer-facing invoice copy carries received payments and
 * bounced checks. A row a staff member voided is staff-only. A bounced check (VOID with checkStatus BOUNCED) stays.
 * Rows that are not VOID keep today's rule (Q4b answers voids only).
 */
import { pickCustomerInvoiceFields } from "./staff-only-fields";

type Row = Record<string, any>;

const invoice = () => ({
  id: "inv-1",
  payments: [
    { id: "p-paid", amount: 10, method: "CASH", status: "PAID", checkStatus: null },
    { id: "p-staff-void", amount: 20, method: "CASH", status: "VOID", checkStatus: null },
    { id: "p-bounced", amount: 30, method: "CHECK", status: "VOID", checkStatus: "BOUNCED" },
    { id: "p-voided-check", amount: 40, method: "CHECK", status: "VOID", checkStatus: "RECORDED" },
    { id: "p-draft", amount: 50, method: "CASH", status: "DRAFT", checkStatus: null },
    { id: "p-pending", amount: 60, method: "CHECK", status: "PENDING", checkStatus: "RECORDED" },
  ],
});

describe("pickCustomerInvoiceFields: staff-voided payment rows are staff-only (H-3p)", () => {
  it("the detail copy keeps received, bounced, unconfirmed and pending rows, and drops both staff voids", () => {
    const out = pickCustomerInvoiceFields(invoice()) as Row;
    expect(out.payments.map((p: Row) => p.id)).toEqual([
      "p-paid",
      "p-bounced",
      "p-draft",
      "p-pending",
    ]);
  });

  it("confirmedPaymentsOnly still keeps only PAID rows", () => {
    const out = pickCustomerInvoiceFields(invoice(), { confirmedPaymentsOnly: true }) as Row;
    expect(out.payments.map((p: Row) => p.id)).toEqual(["p-paid"]);
  });
});
