/** W-2547: the invoice PDF's Payment History prints the document words for a method, never the stored code. */
import { PaymentMethod } from "@prisma/client";
import { pdfTexts, renderInvoicePdfTree, walkPdfTree } from "./testing/invoice-pdf-template-tree";

/** Hand-written on purpose: a new enum value must be given its printed words here. */
const PRINTED: Record<string, string> = {
  CASH: "Cash",
  CHECK: "Check",
  ACH: "Bank transfer",
  OTHER: "Other",
  CREDIT_NOTE: "Credit memo",
  ADVANCE: "Advance",
  CREDIT_CARD: "Credit card",
  ZELLE: "Zelle",
  // A legacy code that is not in the enum.
  BANK_TRANSFER: "Payment",
};
const CODES = [...Object.values(PaymentMethod), "BANK_TRANSFER"];

const payment = (id: string, method: string, over: Record<string, unknown> = {}) => ({
  id,
  method,
  amount: 10,
  status: "PAID",
  paidAt: new Date("2026-11-05T12:00:00Z"),
  ...over,
});

const render = (payments: Record<string, unknown>[]) =>
  renderInvoicePdfTree({
    id: "inv-1",
    invoiceNumber: "INV-1",
    status: "PARTIAL",
    subtotal: 1000,
    taxAmount: 0,
    discount: 0,
    shippingFee: 0,
    total: 1000,
    issueDate: new Date("2026-11-01T12:00:00Z"),
    dueDate: new Date("2026-12-01T00:00:00Z"),
    tenantDay: "2026-11-06",
    balanceDue: 910,
    isOverdue: false,
    customer: { businessName: "Acme Foods" },
    items: [],
    payments,
  });

describe("invoice PDF payment method words (W-2547)", () => {
  it("has expected words for every PaymentMethod value", () => {
    for (const method of Object.values(PaymentMethod)) expect(PRINTED).toHaveProperty(method);
  });

  it("prints each method as words, in order, and no raw code anywhere", () => {
    const tree = render(CODES.map((method, i) => payment(`pay-${i}`, method)));
    const labels = tree
      .filter((el) => el.key?.startsWith("pay-"))
      .map((row) => pdfTexts(walkPdfTree(row))[0]);

    expect(labels).toEqual(CODES.map((code) => PRINTED[code]));
    for (const text of pdfTexts(tree)) expect(CODES).not.toContain(text);
  });

  it("still prints the credit note sub-line and the draft's Pending confirmation", () => {
    const texts = pdfTexts(
      render([
        payment("pay-cn", "CREDIT_NOTE", {
          creditNote: { creditNoteNumber: "CN-7", reason: "Damaged case" },
        }),
        payment("pay-draft", "CHECK", { status: "DRAFT" }),
      ]),
    );

    expect(texts).toContain("Credit CN-7 — Damaged case");
    expect(texts).toContain("Pending confirmation");
  });
});
