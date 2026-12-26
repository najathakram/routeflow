/** W-3064: the invoice PDF names the business's day for a payment; issue and due date are stored days, unchanged. */
import { pdfTexts, renderInvoicePdfTree, walkPdfTree } from "./testing/invoice-pdf-template-tree";

const EVENING = "2026-12-01T02:00:00.000Z"; // 8 PM Nov 30 in Chicago
const TYPED = "2026-11-30T00:00:00.000Z"; // a typed day

const render = (tenantZone: string | undefined, paidAts: string[]) =>
  renderInvoicePdfTree({
    id: "inv-1",
    invoiceNumber: "INV-1",
    status: "PAID",
    subtotal: 100,
    taxAmount: 0,
    discount: 0,
    shippingFee: 0,
    total: 100,
    issueDate: new Date("2026-11-01T00:00:00Z"),
    dueDate: new Date("2026-12-15T00:00:00Z"),
    paidAt: new Date(paidAts[0]),
    tenantDay: "2026-12-05",
    tenantZone,
    balanceDue: 0,
    isOverdue: false,
    customer: { businessName: "Acme Foods" },
    items: [],
    payments: paidAts.map((at, i) => ({
      id: `pay-${i}`,
      method: "CASH",
      amount: 10,
      status: "PAID",
      paidAt: new Date(at),
    })),
  });

describe("invoice PDF payment days (W-3064)", () => {
  it.each([
    ["America/Chicago", [EVENING, TYPED], ["Nov 30, 2026", "Nov 30, 2026"]],
    ["Australia/Sydney", ["2026-11-30T14:00:00.000Z"], ["Dec 1, 2026"]],
    [undefined, [EVENING], ["Dec 1, 2026"]],
  ])("zone %s: each row and the Paid line", (zone, paidAts, days) => {
    const tree = render(zone, paidAts);
    const rowDays = tree
      .filter((el) => el.key?.startsWith("pay-"))
      .map((row) => pdfTexts(walkPdfTree(row)).at(-1));
    expect(rowDays).toEqual(days);
    const texts = pdfTexts(tree);
    expect(texts).toContain(`Paid: ${days[0]}`);
    expect(texts).toContain("Invoice Date: Nov 1, 2026");
    expect(texts).toContain("Due Date: Dec 15, 2026");
  });
});
