import { invoiceDisplayRows, invoiceLineSections } from "../lib/invoice-line-sections";

type Line = { id: string; productCategoryLabel?: string | null; systemKind?: string | null };

const line = (id: string, label: string | null, systemKind: string | null = null): Line => ({
  id,
  productCategoryLabel: label,
  systemKind,
});

describe("invoiceLineSections (W-1485 R7/R8)", () => {
  it("returns null when the invoice is not grouped, so the screen renders as today", () => {
    const lines = [line("a", "Beverages"), line("b", null)];
    expect(invoiceLineSections(lines, null)).toBeNull();
    expect(invoiceLineSections(lines, undefined)).toBeNull();
    expect(invoiceLineSections(lines, "something-else")).toBeNull();
  });

  it("emits a heading before each section, in first-appearance order, Other items last", () => {
    const lines = [
      line("i0", "Beverages"),
      line("i1", "Snacks"),
      line("i2", "beverages "),
      line("i3", null),
    ];
    const rows = invoiceLineSections(lines, "category");
    expect(rows).toEqual([
      { kind: "heading", label: "Beverages" },
      { kind: "item", item: lines[0] },
      { kind: "item", item: lines[2] },
      { kind: "heading", label: "Snacks" },
      { kind: "item", item: lines[1] },
      { kind: "heading", label: "Other items" },
      { kind: "item", item: lines[3] },
    ]);
  });

  it("puts the NSF fee line last inside Other items", () => {
    const nsf = line("fee", null, "NSF_FEE");
    const manual = line("m", "  ");
    const lines = [nsf, line("x", "Snacks"), manual];
    const rows = invoiceLineSections(lines, "category")!;
    expect(rows.map((r) => (r.kind === "heading" ? r.label : r.item.id))).toEqual([
      "Snacks",
      "x",
      "Other items",
      "m",
      "fee",
    ]);
  });

  it("does not mutate or reorder its input, and returns the same line objects", () => {
    const lines = [line("a", "Snacks"), line("b", "Beverages"), line("c", "Snacks")];
    const copy = lines.map((l) => ({ ...l }));
    const ref = [...lines];
    const rows = invoiceLineSections(lines, "category")!;
    expect(lines).toEqual(copy);
    lines.forEach((l, i) => expect(l).toBe(ref[i]));
    const items = rows.flatMap((r) => (r.kind === "item" ? [r.item] : []));
    expect(items).toContain(lines[0]);
    expect(items).toHaveLength(3);
  });

  it("handles an empty line list", () => {
    expect(invoiceLineSections([], "category")).toEqual([]);
  });
});

describe("invoiceDisplayRows", () => {
  it("is the flat stored-order item list when ungrouped (null grouping)", () => {
    const lines = [line("b", "Snacks"), line("a", "Beverages")];
    expect(invoiceDisplayRows(lines, null)).toEqual([
      { kind: "item", item: lines[0] },
      { kind: "item", item: lines[1] },
    ]);
  });

  it("is the sectioned rows when grouped", () => {
    const lines = [line("a", "Snacks"), line("b", null)];
    expect(invoiceDisplayRows(lines, "category")).toEqual(invoiceLineSections(lines, "category"));
  });
});
