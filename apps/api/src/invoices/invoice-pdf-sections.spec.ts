/** W-1485: section headings and totals on the invoice PDF (real template, walked as a tree). */
import { pdfTexts, renderInvoicePdfTree } from "./testing/invoice-pdf-template-tree";
import { planPdfSections } from "./invoice-pdf-sections";

const line = (id: string, label: string | null, subtotal: number) => ({
  id,
  description: `Item ${id}`,
  qty: 1,
  unitPrice: subtotal,
  subtotal,
  productCategoryLabel: label,
});

const ITEMS = [
  line("a", "Snacks", 10.1),
  line("b", "Drinks", 5),
  line("c", "Snacks", 4.9),
  line("d", null, 2.5),
  line("e", "Drinks", -1),
];

const invoice = (over: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-1",
  status: "SENT",
  subtotal: 21.5,
  taxAmount: 0,
  ...{ discount: 0, shippingFee: 0 },
  total: 21.5,
  issueDate: new Date("2026-10-30T12:00:00Z"),
  customer: { businessName: "Acme Foods" },
  items: ITEMS,
  payments: [],
  lineGrouping: "category",
  ...over,
});

const texts = (over: Record<string, unknown> = {}) => pdfTexts(renderInvoicePdfTree(invoice(over)));

describe("invoice PDF section headings and totals (W-1485)", () => {
  it("a grouped invoice prints each heading and its section total; the totals sum to the subtotal", () => {
    const t = texts();
    expect(t.filter((x) => x === "Snacks" || x === "Drinks" || x === "Other items")).toEqual([
      "Snacks",
      "Drinks",
      "Other items",
    ]);
    expect(t).toEqual(
      expect.arrayContaining(["Snacks total", "Drinks total", "Other items total"]),
    );
    const at = (label: string) => t[t.indexOf(label) + 1];
    expect([at("Snacks total"), at("Drinks total"), at("Other items total")]).toEqual([
      "$15.00",
      "$4.00",
      "$2.50",
    ]);
    // 15.00 + 4.00 + 2.50 === the stored 21.50; lines print in grouped order
    expect(t.indexOf("Item a")).toBeLessThan(t.indexOf("Item c"));
    expect(t.indexOf("Item c")).toBeLessThan(t.indexOf("Snacks total"));
    expect(t.indexOf("Item e")).toBeLessThan(t.indexOf("Drinks total"));
  });

  it("GUARD: a stored subtotal that differs from the sum prints headings and no section totals", () => {
    const t = texts({ subtotal: 21.51 });
    expect(t).toEqual(expect.arrayContaining(["Snacks", "Drinks", "Other items"]));
    expect(t.some((x) => x.endsWith(" total"))).toBe(false);
  });

  it("an ungrouped invoice prints no headings and no section totals", () => {
    for (const lineGrouping of [null, undefined]) {
      const t = texts({ lineGrouping });
      expect(t).not.toContain("Snacks");
      expect(t).not.toContain("Other items");
      expect(t.some((x) => x.endsWith(" total"))).toBe(false);
      expect(t).toEqual(expect.arrayContaining(["Item a", "Item b", "Item c", "Item d", "Item e"]));
    }
  });
});

it("GUARD: a one-cent mismatch either way holds the totals back", () => {
  for (const stored of [21.49, 21.51]) {
    expect(planPdfSections(ITEMS, "category", stored)?.totalsPrinted).toBe(false);
  }
  expect(planPdfSections(ITEMS, "category", 21.5)?.totalsPrinted).toBe(true);
});

it("planPdfSections: null when not grouped; compares in cents, so float noise does not trip the guard", () => {
  expect(planPdfSections(ITEMS, null, 21.5)).toBeNull();
  const noisy = [line("a", "X", 0.1), line("b", "X", 0.2)];
  expect(planPdfSections(noisy, "category", 0.3)?.totalsPrinted).toBe(true);
});
