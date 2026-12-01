/**
 * W-1486 T5 (R4): the locked sections of the invoice template always print. With every switch in the editor's list
 * turned to its hiding value, the PDF still shows the invoice's identity, the letterhead, Bill To, each line's own
 * figures and how the total is made.
 *
 * "Everything off" is built from `INVOICE_TEMPLATE_SECTIONS` (packages/types/api/invoice-template.ts), not typed here,
 * so a switch added to the list later is covered with no edit to this file. The tree comes from the real template
 * (testing/invoice-pdf-template-tree.ts); the locked list is the spec's §3, which SA-C took as answer (a) to Q2 (7288159670).
 * Value-loads @routeflow/types as invoice-template.parity.spec.ts does: it runs in Jest, never in dist.
 */
import type { InvoiceTemplateSection } from "@routeflow/types";
import {
  pdfTexts,
  renderInvoicePdfTree,
  walkPdfTree,
  type PdfEl,
} from "./testing/invoice-pdf-template-tree";

// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const shared = require("@routeflow/types") as {
  INVOICE_TEMPLATE_SECTIONS?: readonly InvoiceTemplateSection[];
};
const SECTIONS = shared.INVOICE_TEMPLATE_SECTIONS ?? [];

/** Each switch at the value that hides its section: a hide* key set true, a show* key set false. */
function everythingOff(): Record<string, boolean> {
  const off: Record<string, boolean> = {};
  for (const s of SECTIONS) {
    if (s.control.kind === "switch") off[s.control.field] = s.control.shownWhenAbsent;
  }
  return off;
}

/** T5's invoice: INV-9001 for an acme customer, one line, discount 5.00, tax 3.30 plus an Excise levy 1.20. */
const invoice = (over: Record<string, unknown> = {}) => ({
  id: "inv-9001",
  invoiceNumber: "INV-9001",
  status: "SENT",
  issueDate: new Date("2026-11-30T12:00:00Z"),
  dueDate: new Date("2026-12-30T12:00:00Z"),
  generatedAt: new Date("2026-11-30T15:00:00Z"),
  tenantZone: "UTC",
  // 55.00 - 5.00 + (3.30 tax + 1.20 levy) = 54.50
  subtotal: 55,
  discount: 5,
  taxAmount: 4.5,
  shippingFee: 0,
  total: 54.5,
  totalPaid: 0,
  creditApplied: 0,
  advanceApplied: 0,
  tenant: {
    businessName: "Acme Foods",
    addressLine1: "100 Market St",
    city: "Springfield",
    state: "IL",
    zip: "62701",
  },
  customer: {
    businessName: "Acme Corner Store",
    contactName: "Pat Doe",
    addresses: [
      { line1: "200 Main St", city: "Springfield", state: "IL", zip: "62702", isDefault: true },
    ],
  },
  items: [
    {
      id: "line-1",
      description: "Sparkling Water 12pk",
      qty: 5,
      unitPrice: 11,
      discount: 0,
      taxRate: 0,
      subtotal: 55,
      categoryTaxAmount: 1.2,
      trackedCategory: { id: "cat-excise", name: "Excise", taxType: null },
    },
  ],
  payments: [],
  ...over,
});

const treeFor = (over: Record<string, unknown> = {}) =>
  renderInvoicePdfTree(invoice({ ...everythingOff(), ...over }));
const textsFor = (over: Record<string, unknown> = {}) => pdfTexts(treeFor(over));

/**
 * A totals line: an element whose whole text is exactly a label and its figure. A bare "Subtotal" would also match the
 * line table's column header, so a hidden totals row could pass unseen.
 */
const hasRow = (tree: readonly PdfEl[], label: (l: string) => boolean, figure: string) =>
  tree.some((el) => {
    const t = pdfTexts(walkPdfTree(el.props?.children));
    return t.length === 2 && label(t[0]) && t[1] === figure;
  });
const is = (want: string) => (l: string) => l === want;

const has = (texts: readonly string[], exact: string) => texts.includes(exact);
const startsWith = (texts: readonly string[], prefix: string) =>
  texts.some((t) => t.startsWith(prefix) && t.length > prefix.length);

describe("W-1486 T5: the locked sections print with every switch off", () => {
  it("everything-off comes from the list: at least the six layout switches, each at its hiding value", () => {
    const off = everythingOff();
    expect(Object.keys(off).length).toBeGreaterThanOrEqual(6);
    expect(off).toMatchObject({ hideBalanceDue: true, hideAmountPaid: true });
    expect(off.showAccountBalance).toBe(false);
  });

  const tree = treeFor();
  const texts = pdfTexts(tree);

  it.each<[string, (t: readonly string[]) => boolean]>([
    ["the INVOICE title", (t) => has(t, "INVOICE")],
    ["the invoice number", (t) => has(t, "INV-9001")],
    ["the invoice date", (t) => startsWith(t, "Invoice Date: ")],
    ["the business name", (t) => has(t, "Acme Foods")],
    ["the business address", (t) => has(t, "100 Market St")],
    ["the Bill To name", (t) => has(t, "Acme Corner Store")],
    ["the Bill To address", (t) => startsWith(t, "200 Main St, Springfield")],
    ["the line's description", (t) => has(t, "Sparkling Water 12pk")],
    ["the line's amount", (t) => has(t, "$55.00")],
    ["the Subtotal row", () => hasRow(tree, is("Subtotal"), "$55.00")],
    ["the Tax row", () => hasRow(tree, is("Tax"), "$3.30")],
    ["the Excise levy row", () => hasRow(tree, (l) => l.startsWith("Excise"), "$1.20")],
    ["the Discount row", () => hasRow(tree, is("Discount"), "-$5.00")],
    ["the Total row", () => hasRow(tree, is("Total"), "$54.50")],
    ["Powered by RouteFlow", (t) => has(t, "Powered by RouteFlow")],
    ["the Generated stamp", (t) => startsWith(t, "Generated ")],
  ])("%s", (_name, prints) => {
    expect(prints(texts)).toBe(true);
  });

  it("credit and advance applied still print [both are locked, not under Show amount paid]", () => {
    const t = treeFor({ creditApplied: 10, advanceApplied: 4.5, total: 54.5 });
    expect(hasRow(t, (l) => l.startsWith("Credit issued"), "-$10.00")).toBe(true);
    expect(hasRow(t, is("Advance applied"), "-$4.50")).toBe(true);
  });

  it("a draft still prints its DRAFT badge and watermark", () => {
    const t = textsFor({ variant: "draft" });
    expect(t.filter((x) => x === "DRAFT")).toHaveLength(2);
  });

  it("the walker reads inside the template's own components (the status stamp is drawn by StatusBadge)", () => {
    expect(has(texts, "SENT")).toBe(true);
  });

  it("the switches really hide their own lines: the fixture is not passing because nothing hides", () => {
    const on = pdfTexts(renderInvoicePdfTree(invoice({ totalPaid: 0 })));
    expect(has(on, "Balance Due")).toBe(true);
    expect(has(texts, "Balance Due")).toBe(false);
  });
});
