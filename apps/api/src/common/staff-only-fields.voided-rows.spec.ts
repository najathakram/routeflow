/**
 * W-1469 H-3p (owner, Q4b: "Hide voids from customers"): a customer-facing invoice copy carries received payments and
 * bounced checks only. A staff void, an unconfirmed (DRAFT) and a pending (PENDING) row are staff-only.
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
  it("the detail copy keeps the received row and the bounced check; staff voids, DRAFT and PENDING are dropped", () => {
    const out = pickCustomerInvoiceFields(invoice()) as Row;
    expect(out.payments.map((p: Row) => p.id)).toEqual(["p-paid", "p-bounced"]);
  });

  it("confirmedPaymentsOnly still keeps only PAID rows", () => {
    const out = pickCustomerInvoiceFields(invoice(), { confirmedPaymentsOnly: true }) as Row;
    expect(out.payments.map((p: Row) => p.id)).toEqual(["p-paid"]);
  });
});
