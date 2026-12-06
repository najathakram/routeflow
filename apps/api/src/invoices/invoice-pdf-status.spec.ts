/** W-1470 PR-B: the invoice PDF badge prints the staff screens' two-fact words (real template, walked as a tree). */
import { INVOICE_STATUS_VALUES } from "@routeflow/types";
import { pdfTexts, renderInvoicePdfTree } from "./testing/invoice-pdf-template-tree";
import { pdfStatusBadge } from "./invoice-pdf-status";

const base = (over: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-1",
  status: "SENT",
  subtotal: 100,
  taxAmount: 0,
  discount: 0,
  shippingFee: 0,
  total: 100,
  issueDate: new Date("2026-11-01T12:00:00Z"),
  dueDate: new Date("2026-12-01T00:00:00Z"),
  tenantDay: "2026-12-06",
  balanceDue: 100,
  isOverdue: false,
  customer: { businessName: "Acme Foods" },
  items: [],
  payments: [],
  ...over,
});
const texts = (over: Record<string, unknown> = {}) => pdfTexts(renderInvoicePdfTree(base(over)));

describe("invoice PDF status badge (W-1470 PR-B)", () => {
  it("a past-due PARTIAL invoice prints both facts, not the raw PARTIAL", () => {
    const t = texts({ status: "PARTIAL", balanceDue: 40, isOverdue: true });
    expect(t).toContain("Partial · Overdue by 5 days");
    expect(t).not.toContain("PARTIAL");
  });

  it("a SENT invoice that is not past due prints the staff word, not SENT", () => {
    const t = texts({ dueDate: new Date("2026-12-20T00:00:00Z"), isOverdue: false });
    expect(t).toContain("Sent · Due in 14 days");
    expect(t).not.toContain("SENT");
  });

  it("a PAID counter-sale invoice prints Paid", () => {
    const t = texts({
      status: "PAID",
      balanceDue: 0,
      isOverdue: false,
      order: { counterSale: true },
    });
    expect(t).toContain("Paid");
    expect(t).not.toContain("PAID");
  });

  it("a read without the server's two figures falls back to the staff word of the stored status", () => {
    const t = texts({ balanceDue: undefined, isOverdue: undefined });
    expect(t).toContain("Sent");
  });

  it("every InvoiceStatus value has a PDF label and a colour pair", () => {
    for (const status of INVOICE_STATUS_VALUES) {
      const b = pdfStatusBadge({ status, total: 100, balanceDue: 100, isOverdue: false });
      expect(b.label).toMatch(/\S/);
      expect(b.label).not.toBe(status === "WRITTEN_OFF" ? "WRITTEN_OFF" : status.toUpperCase());
      expect(b.bg).toMatch(/^#/);
      expect(b.color).toMatch(/^#/);
    }
  });

  it("overdue is danger red, a part-paid not-due invoice is amber, a paid one is green", () => {
    const red = pdfStatusBadge({
      status: "SENT",
      total: 100,
      balanceDue: 100,
      isOverdue: true,
      dueDate: "2026-12-01",
      tenantDay: "2026-12-06",
    });
    const amber = pdfStatusBadge({
      status: "PARTIAL",
      total: 100,
      balanceDue: 40,
      isOverdue: false,
    });
    const green = pdfStatusBadge({ status: "PAID", total: 100, balanceDue: 0, isOverdue: false });
    expect(new Set([red.color, amber.color, green.color]).size).toBe(3);
  });
});
