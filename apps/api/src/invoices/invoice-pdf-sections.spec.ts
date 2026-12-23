/** W-1485: section headings and totals on the invoice PDF (real template, walked as a tree). */
import { pdfTexts, renderInvoicePdfTree, type PdfEl } from "./testing/invoice-pdf-template-tree";
import { categorySummaryRows, planPdfSections } from "./invoice-pdf-sections";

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
  it("a grouped invoice prints each heading and its section subtotal; the totals sum to the subtotal", () => {
    const t = texts();
    expect(t.filter((x) => x === "Snacks" || x === "Drinks" || x === "Other items")).toEqual([
      "Snacks",
      "Drinks",
      "Other items",
    ]);
    expect(t).toEqual(
      expect.arrayContaining(["Snacks subtotal", "Drinks subtotal", "Other items subtotal"]),
    );
    const at = (label: string) => t[t.indexOf(label) + 1];
    expect([at("Snacks subtotal"), at("Drinks subtotal"), at("Other items subtotal")]).toEqual([
      "$15.00",
      "$4.00",
      "$2.50",
    ]);
    // 15.00 + 4.00 + 2.50 === the stored 21.50; lines print in grouped order
    expect(t.indexOf("Item a")).toBeLessThan(t.indexOf("Item c"));
    expect(t.indexOf("Item c")).toBeLessThan(t.indexOf("Snacks subtotal"));
    expect(t.indexOf("Item e")).toBeLessThan(t.indexOf("Drinks subtotal"));
  });

  it("GUARD: a stored subtotal that differs from the sum prints headings and no section totals", () => {
    const t = texts({ subtotal: 21.51 });
    expect(t).toEqual(expect.arrayContaining(["Snacks", "Drinks", "Other items"]));
    expect(t.some((x) => x.endsWith(" subtotal"))).toBe(false);
  });

  it("an ungrouped invoice prints no headings and no section totals", () => {
    for (const lineGrouping of [null, undefined]) {
      const t = texts({ lineGrouping });
      expect(t).not.toContain("Snacks");
      expect(t).not.toContain("Other items");
      expect(t.some((x) => x.endsWith(" subtotal"))).toBe(false);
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

const MASTER_UNGROUPED = [
  "RF",
  "RouteFlow",
  "INVOICE",
  "INV-1",
  "Sent",
  "Bill To",
  "Acme Foods",
  "Invoice Details",
  "Invoice Date: Oct 30, 2026",
  "Description",
  "Qty",
  "Unit Price",
  "Subtotal",
  "Item a",
  "1",
  "$10.10",
  "$10.10",
  "Item b",
  "1",
  "$5.00",
  "$5.00",
  "Item c",
  "1",
  "$4.90",
  "$4.90",
  "Item d",
  "1",
  "$2.50",
  "$2.50",
  "Item e",
  "1",
  "-$1.00",
  "-$1.00",
  "Items",
  "5 lines · 5 pcs",
  "Subtotal",
  "$21.50",
  "Total",
  "$21.50",
  "Balance Due",
  "$21.50",
  "RouteFlow",
  "Powered by RouteFlow",
  "Generated Nov 30, 2026, 3:00 PM UTC",
];

it("an ungrouped invoice's pdfTexts equal the template as master printed it (captured from 4a77586b31)", () => {
  const generatedAt = new Date("2026-11-30T15:00:00Z");
  expect(
    pdfTexts(renderInvoicePdfTree(invoice({ lineGrouping: null, generatedAt, tenantZone: "UTC" }))),
  ).toEqual(MASTER_UNGROUPED);
});

describe("section row layout", () => {
  const deep = (n: unknown): string =>
    Array.isArray(n)
      ? n.map(deep).join("")
      : typeof n === "string" || typeof n === "number"
        ? String(n)
        : n && typeof n === "object" && "props" in n
          ? deep((n as PdfEl).props?.children)
          : "";
  const flat = (style: unknown) => Object.assign({}, ...[style].flat().filter(Boolean));
  const rowOf = (text: string, over = {}) =>
    renderInvoicePdfTree(invoice(over)).find(
      (el) =>
        Array.isArray(el.props?.children) &&
        el.props.children.length > 1 &&
        deep(el.props.children).startsWith(text) &&
        deep(el.props.children).length < text.length + 10,
    ) as PdfEl;

  it("the subtotal row has a top border and spacer columns, so the amount sits in the Amount column", () => {
    const row = rowOf("Snacks subtotal");
    expect(flat(row.props?.style).borderTopWidth).toBe(1);
    expect((row.props?.children as unknown[]).filter(Boolean)).toHaveLength(4); // description, qty, unit, amount
    const perPiece = rowOf("Snacks subtotal", {
      items: ITEMS.map((i) => ({ ...i, perBaseUnit: { price: 1, unit: "pc" } })),
    });
    // description, qty, unit, per-piece spacer, amount: the item table's five columns (#5141 R-2214 MINOR 5)
    expect((perPiece.props?.children as unknown[]).filter(Boolean)).toHaveLength(5);
  });

  it("the subtotal rule is darker than the line borders above it (#5141 R-2214 MINOR 4)", () => {
    const rule = flat(rowOf("Snacks subtotal").props?.style).borderTopColor;
    expect(rule).toBe("#64748b");
    expect(rule).not.toBe("#e2e8f0");
  });

  it("hideSectionSubtotals omits the subtotal rows, keeps headings and lines; default prints them", () => {
    const on = texts({ hideSectionSubtotals: true });
    expect(on.some((x) => x.endsWith(" subtotal"))).toBe(false);
    expect(on).toEqual(expect.arrayContaining(["Snacks", "Drinks", "Other items", "Item a"]));
    expect(on).not.toContain("$15.00");
    // the document totals still print with the subtotal rows off
    expect(on[on.indexOf("Total") + 1]).toBe("$21.50");
    for (const off of [
      texts(),
      texts({ hideSectionSubtotals: false }),
      texts({ hideSectionSubtotals: null }),
    ])
      expect(off).toEqual(expect.arrayContaining(["Snacks subtotal", "$15.00"]));
  });

  it("a heading row asks for room ahead (never alone at a page bottom) and its text fills the row", () => {
    const row = renderInvoicePdfTree(invoice()).find(
      (el) => el.props?.minPresenceAhead !== undefined && deep(el.props.children) === "Snacks",
    ) as PdfEl;
    expect(row.props?.minPresenceAhead).toBeGreaterThan(0);
    const text = row.props?.children as PdfEl;
    expect(flat(text.props?.style).flex).toBe(1);
  });
});

it("planPdfSections: a null, blank or negative stored subtotal prints headings and no section totals, even when the sections sum to zero", () => {
  const zero = [line("a", "Snacks", 5), line("b", "Snacks", -5)];
  for (const stored of [null, undefined, "", -1]) {
    const plan = planPdfSections(zero, "category", stored);
    expect(plan?.totalsPrinted).toBe(false);
    expect(plan?.sections.every((s) => s.total === null)).toBe(true);
    expect(plan?.sections).toHaveLength(1);
  }
  expect(planPdfSections(zero, "category", "0.00")?.totalsPrinted).toBe(true);
});

/**
 * W-1367 PR-2/3: the "Summary by category" block after the line table. Off by default (the tenant's showCategorySummary);
 * when on it prints under the same reconcile guard as the section subtotals, and independent of hideSectionSubtotals.
 */
describe("invoice PDF category summary (W-1367)", () => {
  const SUMMARY = "Summary by category";
  const on = (over: Record<string, unknown> = {}) => texts({ showCategorySummary: true, ...over });
  const after = (t: string[]) => t.slice(t.indexOf(SUMMARY) + 1);

  it("is off by default: the document is unchanged until a tenant turns it on", () => {
    for (const showCategorySummary of [undefined, null, false]) {
      expect(texts({ showCategorySummary })).not.toContain(SUMMARY);
    }
  });

  it("prints one row per section, in section order, equal to the section subtotals", () => {
    const t = on();
    expect(t).toContain(SUMMARY);
    expect(after(t).slice(0, 6)).toEqual([
      "Snacks",
      "$15.00",
      "Drinks",
      "$4.00",
      "Other items",
      "$2.50",
    ]);
    // the headings before the summary are exactly the section headings (the summary adds no extra section)
    const headings = t
      .slice(0, t.indexOf(SUMMARY))
      .filter((x) => x === "Snacks" || x === "Drinks" || x === "Other items");
    expect(headings).toEqual(["Snacks", "Drinks", "Other items"]);
  });

  it("prints after the lines and before the Totals box", () => {
    const t = on();
    expect(t.indexOf(SUMMARY)).toBeGreaterThan(t.indexOf("Item e"));
    expect(t.indexOf(SUMMARY)).toBeLessThan(t.lastIndexOf("Subtotal"));
  });

  it("a boxed line counts its stored subtotal, never qty times unit price", () => {
    const boxed = { ...line("x", "Snacks", 7.5), qty: 12, unitPrice: 1, boxes: 1, unitsPerBox: 12 };
    const t = on({ items: [boxed, line("y", "Drinks", 2.5)], subtotal: 10, total: 10 });
    expect(after(t).slice(0, 4)).toEqual(["Snacks", "$7.50", "Drinks", "$2.50"]);
  });

  it("is independent of hideSectionSubtotals (the section rows hide, the summary stays)", () => {
    const t = on({ hideSectionSubtotals: true });
    expect(t).toContain(SUMMARY);
    expect(t.some((x) => x.endsWith(" subtotal"))).toBe(false);
  });

  it("is hidden when the totals do not reconcile to the stored subtotal", () => {
    expect(on({ subtotal: 21.51 })).not.toContain(SUMMARY);
  });

  it("is hidden when the invoice is not grouped by category", () => {
    for (const lineGrouping of [null, undefined, "flat"]) {
      expect(on({ lineGrouping })).not.toContain(SUMMARY);
    }
  });

  it("is hidden for a single-category invoice and for an empty invoice", () => {
    expect(on({ items: [line("a", "Snacks", 21.5)] })).not.toContain(SUMMARY);
    expect(on({ items: [], subtotal: 0, total: 0 })).not.toContain(SUMMARY);
  });
});

describe("categorySummaryRows (W-1367)", () => {
  it("returns title and total rows only when enabled and the plan printed its totals", () => {
    const ok = planPdfSections(ITEMS, "category", 21.5);
    expect(categorySummaryRows(ok, true)).toEqual([
      { title: "Snacks", total: 15 },
      { title: "Drinks", total: 4 },
      { title: "Other items", total: 2.5 },
    ]);
    expect(categorySummaryRows(ok)).toBeNull();
    expect(categorySummaryRows(ok, false)).toBeNull();
    expect(categorySummaryRows(planPdfSections(ITEMS, "category", 21.51), true)).toBeNull();
    expect(categorySummaryRows(planPdfSections(ITEMS, null, 21.5), true)).toBeNull();
  });
});

describe("W-2719: Total by product on the invoice PDF", () => {
  it("prints every product's row, not only the first", () => {
    const row = (key: string, name: string, headline: string, detail: string | null) => ({
      key,
      name,
      lines: 2,
      headline,
      detail,
    });
    const t = texts({
      productTotals: [
        row("a", "Acme Cola", "25 cans", "2 boxes · 1 can"),
        row("b", "Acme Juice", "6 bottles", null),
      ],
    });
    for (const word of [
      "Total by product",
      "Acme Cola",
      "25\u00a0cans",
      "Acme Juice",
      "6\u00a0bottles",
    ])
      expect(t).toContain(word);
    expect(t).toContain("2\u00a0boxes · 1\u00a0can");
  });
});
