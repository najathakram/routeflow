import { invoiceCategorySummary, invoiceLineSections } from "./invoice-line-sections";

/**
 * W-1485 R8 (SA-1308): the rows a page prints for a grouped invoice: a heading, then that section's lines, in the stored
 * order. A null result means "not grouped": the page renders as it always did.
 */
const line = (id: string, productCategoryLabel: string | null) => ({ id, productCategoryLabel });

describe("invoiceLineSections", () => {
  it("returns null when the invoice is not grouped", () => {
    const items = [line("a", "Beverages")];
    expect(invoiceLineSections(items, null)).toBeNull();
    expect(invoiceLineSections(items, undefined)).toBeNull();
    expect(invoiceLineSections(items, "other")).toBeNull();
  });

  it("puts a heading before each section, folds labels, and ends with Other items", () => {
    const items = [
      line("i0", "Beverages"),
      line("i1", "Snacks"),
      line("i2", "beverages "),
      line("i3", null),
    ];
    const rows = invoiceLineSections(items, "category");
    expect(rows).toEqual([
      { kind: "heading", label: "Beverages" },
      { kind: "item", item: items[0] },
      { kind: "item", item: items[2] },
      { kind: "heading", label: "Snacks" },
      { kind: "item", item: items[1] },
      { kind: "heading", label: "Other items" },
      { kind: "item", item: items[3] },
    ]);
  });

  it("does not mutate its input", () => {
    const items = [line("i0", "Snacks"), line("i1", "Beverages"), line("i2", null)];
    const copy = JSON.parse(JSON.stringify(items));
    invoiceLineSections(items, "category");
    expect(items).toEqual(copy);
  });

  it("adds a subtotal row after each section when the stored subtotal reconciles", () => {
    const items = [
      { ...line("i0", "Beverages"), subtotal: 10.1 },
      { ...line("i1", "Snacks"), subtotal: 5 },
      { ...line("i2", "Beverages"), subtotal: -2.1 },
    ];
    const rows = invoiceLineSections(items, "category", "13.00");
    expect(rows?.filter((r) => r.kind === "subtotal")).toEqual([
      { kind: "subtotal", label: "Beverages", total: 8 },
      { kind: "subtotal", label: "Snacks", total: 5 },
    ]);
    expect(rows?.map((r) => r.kind)).toEqual([
      "heading",
      "item",
      "item",
      "subtotal",
      "heading",
      "item",
      "subtotal",
    ]);
  });

  it("prints no subtotal rows when the totals do not sum to the stored subtotal", () => {
    const items = [{ ...line("i0", "Beverages"), subtotal: 10 }];
    const rows = invoiceLineSections(items, "category", "10.50");
    expect(rows?.some((r) => r.kind === "subtotal")).toBe(false);
    expect(rows?.[0]).toEqual({ kind: "heading", label: "Beverages" });
  });
});

/** W-1367 PR-2: the "Summary by category" rows under the staff invoice page, same reconcile guard as the section subtotals. */
describe("invoiceCategorySummary", () => {
  const sub = (id: string, productCategoryLabel: string | null, subtotal: number) => ({
    id,
    productCategoryLabel,
    subtotal,
  });
  const items = [
    sub("a", "Snacks", 10.1),
    sub("b", "Drinks", 5),
    sub("c", "Snacks", 4.9),
    sub("d", null, 2.5),
  ];

  it("lists each section in section order and the totals sum to the stored subtotal", () => {
    const rows = invoiceCategorySummary(items, "category", 22.5);
    expect(rows).toEqual([
      { title: "Snacks", total: 15 },
      { title: "Drinks", total: 5 },
      { title: "Other items", total: 2.5 },
    ]);
    expect(rows!.reduce((s, r) => s + Math.round(r.total * 100), 0)).toBe(2250);
  });

  it("is null when not reconciled, not grouped, single category or empty", () => {
    expect(invoiceCategorySummary(items, "category", 22.51)).toBeNull();
    expect(invoiceCategorySummary(items, null, 22.5)).toBeNull();
    expect(invoiceCategorySummary(items, "category", undefined)).toBeNull();
    expect(invoiceCategorySummary([sub("a", "Snacks", 3)], "category", 3)).toBeNull();
    expect(invoiceCategorySummary([], "category", 0)).toBeNull();
  });
});
