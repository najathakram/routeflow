import { groupInvoiceLines, OTHER_ITEMS_TITLE, type GroupableLine } from "./invoice-line-groups";

/**
 * W-1485 R7 (SA-1308): `groupInvoiceLines` puts headings over an invoice's STORED line order. Presentation, not money.
 * It never sorts, never reads a locale collator, never mutates its input (SA-874).
 */
type L = GroupableLine & { id: string };
const l = (id: string, label: string | null | undefined, systemKind?: string | null): L => ({
  id,
  productCategoryLabel: label,
  systemKind,
});
const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);

describe("groupInvoiceLines", () => {
  it("returns null for a null or undefined grouping", () => {
    expect(groupInvoiceLines([l("a", "Beverages")], null)).toBeNull();
    expect(groupInvoiceLines([l("a", "Beverages")], undefined)).toBeNull();
  });

  it("returns null for any grouping other than category", () => {
    expect(groupInvoiceLines([l("a", "Beverages")], "")).toBeNull();
    expect(groupInvoiceLines([l("a", "Beverages")], "CATEGORY")).toBeNull();
    expect(groupInvoiceLines([l("a", "Beverages")], "az")).toBeNull();
  });

  it("returns an empty array for category grouping of no lines", () => {
    expect(groupInvoiceLines([], "category")).toEqual([]);
  });

  it("groups by trimmed case-folded label in first-appearance order with Other items last", () => {
    const rows = [
      l("0", "Beverages"),
      l("1", "Snacks"),
      l("2", "beverages "),
      l("3", null),
      l("4", "Snacks"),
    ];
    const out = groupInvoiceLines(rows, "category")!;
    expect(out.map((s) => s.title)).toEqual(["Beverages", "Snacks", OTHER_ITEMS_TITLE]);
    expect(out.map((s) => ids(s.lines))).toEqual([["0", "2"], ["1", "4"], ["3"]]);
    expect(out.map((s) => s.other)).toEqual([false, false, true]);
  });

  it("titles a section with the first-seen trimmed spelling", () => {
    const out = groupInvoiceLines([l("0", " beverages "), l("1", "BEVERAGES")], "category")!;
    expect(out).toHaveLength(1);
    expect(out[0].title).toBe("beverages");
  });

  it("never sorts: Zeta stays before Alpha", () => {
    const out = groupInvoiceLines([l("z", "Zeta"), l("a", "Alpha")], "category")!;
    expect(out.map((s) => s.title)).toEqual(["Zeta", "Alpha"]);
  });

  it("keeps lines inside a section in input order", () => {
    const out = groupInvoiceLines([l("9", "A"), l("2", "A"), l("5", "A")], "category")!;
    expect(ids(out[0].lines)).toEqual(["9", "2", "5"]);
  });

  it("sends null, empty and whitespace labels to one Other items section", () => {
    const out = groupInvoiceLines(
      [l("0", null), l("1", ""), l("2", "   "), l("3", undefined)],
      "category",
    )!;
    expect(out).toHaveLength(1);
    expect(out[0].other).toBe(true);
    expect(out[0].title).toBe("Other items");
    expect(ids(out[0].lines)).toEqual(["0", "1", "2", "3"]);
  });

  it("keeps Other items last even when the first line is uncategorised", () => {
    const out = groupInvoiceLines([l("0", null), l("1", "Snacks")], "category")!;
    expect(out.map((s) => s.title)).toEqual(["Snacks", "Other items"]);
  });

  it("does not collide a real category named like Other items with the Other section", () => {
    const out = groupInvoiceLines([l("0", "Other items"), l("1", null)], "category")!;
    expect(out).toHaveLength(2);
    expect(out[0].other).toBe(false);
    expect(out[1].other).toBe(true);
    expect(out[0].key).not.toBe(out[1].key);
  });

  it("omits Other items when it has no lines", () => {
    const out = groupInvoiceLines([l("0", "A")], "category")!;
    expect(out.some((s) => s.other)).toBe(false);
  });

  it("moves the NSF fee to the end of Other items, keeping relative order", () => {
    const out = groupInvoiceLines(
      [l("nsf", null, "NSF_FEE"), l("m1", null), l("m2", ""), l("nsf2", null, "NSF_FEE")],
      "category",
    )!;
    expect(ids(out[0].lines)).toEqual(["m1", "m2", "nsf", "nsf2"]);
  });

  it("does not move an NSF fee out of a real category", () => {
    const out = groupInvoiceLines([l("nsf", "Fees", "NSF_FEE"), l("x", "Fees")], "category")!;
    expect(ids(out[0].lines)).toEqual(["nsf", "x"]);
  });

  it("does not mutate the input and returns new arrays", () => {
    const rows = [l("0", "B"), l("1", null, "NSF_FEE"), l("2", "b "), l("3", null)];
    const clone = JSON.parse(JSON.stringify(rows));
    const out = groupInvoiceLines(rows, "category")!;
    expect(rows).toEqual(clone);
    expect(ids(rows)).toEqual(["0", "1", "2", "3"]);
    for (const s of out) {
      expect(s.lines).not.toBe(rows);
      for (const line of s.lines) expect(rows).toContain(line);
    }
  });

  it("works on a frozen input", () => {
    const rows = Object.freeze([Object.freeze(l("0", "A")), Object.freeze(l("1", null))]);
    expect(() => groupInvoiceLines(rows, "category")).not.toThrow();
  });
});
