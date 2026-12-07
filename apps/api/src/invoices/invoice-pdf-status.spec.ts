/** W-1470 PR-B: the invoice PDF badge prints the staff screens' two-fact words (real template, walked as a tree). */
import { INVOICE_STATUS_VALUES } from "@routeflow/types";
import { pdfTexts, renderInvoicePdfTree } from "./testing/invoice-pdf-template-tree";
import { pdfPaymentState, pdfStatusBadge, TONE_COLORS } from "./invoice-pdf-status";
import { pdfTotalsVisibility } from "./invoice-pdf-totals-visibility";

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
const later = new Date("2026-12-20T00:00:00Z"); // 14 days after the fixed tenant day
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

  // Owner 2026-11-18: the badge never says more about payment than the totals block (pdfTotalsVisibility).
  it("a part-paid SENT invoice with Amount Paid shown prints Partial", () => {
    const t = texts({ balanceDue: 40, dueDate: later, hideAmountPaid: false });
    expect(t).toContain("Partial · Due in 14 days");
  });

  it("a part-paid SENT invoice with Amount Paid hidden prints no Partial, only the non-payment words", () => {
    const t = texts({ balanceDue: 40, dueDate: later, hideAmountPaid: true });
    expect(t.some((x) => x.startsWith("Partial"))).toBe(false);
    expect(t).toContain("Sent · Due in 14 days");
  });

  it("a part-paid past-due SENT invoice with Amount Paid hidden prints Sent plus overdue", () => {
    const t = texts({
      balanceDue: 40,
      isOverdue: true,
      dueDate: new Date("2026-12-01T00:00:00Z"),
      hideAmountPaid: true,
    });
    expect(t).toContain("Sent · Overdue by 5 days");
  });

  it("a stored PARTIAL, part-paid and past due, with Amount Paid hidden prints Overdue by N days", () => {
    const t = texts({ status: "PARTIAL", balanceDue: 40, isOverdue: true, hideAmountPaid: true });
    expect(t).toContain("Sent · Overdue by 5 days");
    expect(t.some((x) => x.startsWith("Partial"))).toBe(false);
  });

  it("a stored SENT with nothing owed and Amount Paid hidden prints no stamp, never Due in N days", () => {
    const t = texts({ balanceDue: 0, dueDate: later, hideAmountPaid: true });
    expect(
      t.some((x) => x.startsWith("Sent") || x.startsWith("Partial") || x.includes("Due in")),
    ).toBe(false);
    expect(texts({ balanceDue: 0, dueDate: later, hideAmountPaid: false })).toContain("Sent");
  });

  it("the stamp is decided on the server's payment state, whatever the stored status", () => {
    const hide = { hideAmountPaid: true, totalPaid: 40, paymentCount: 1 };
    const stamp = (status: string, balanceDue: number) =>
      pdfTotalsVisibility({
        ...hide,
        status,
        paymentState: pdfPaymentState({ status, total: 100, balanceDue, isOverdue: false }),
      }).statusBadge;
    expect(stamp("SENT", 60)).toBe(true);
    expect(stamp("PARTIAL", 60)).toBe(true);
    expect(stamp("PARTIAL", 100)).toBe(true);
    expect(stamp("SENT", 0)).toBe(false);
    expect(stamp("PARTIAL", 0)).toBe(false);
    expect(stamp("PAID", 0)).toBe(false);
    expect(
      pdfTotalsVisibility({ ...hide, status: "PARTIAL", paymentState: "PARTIAL" }).paymentFact,
    ).toBe(false);
  });
});

const channel = (v: number) => {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const luminance = (hex: string) =>
  [1, 3, 5]
    .map((i) => channel(parseInt(hex.slice(i, i + 2), 16)))
    .reduce((a, c, i) => a + c * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe("invoice PDF badge colours (WCAG AA for 8 pt bold)", () => {
  it.each(Object.entries(TONE_COLORS))("the %s tone reaches 4.5:1", (_tone, { bg, color }) => {
    expect(contrast(color, bg)).toBeGreaterThanOrEqual(4.5);
  });
});
