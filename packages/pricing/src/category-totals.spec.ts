import { categoryTotals, reconcileCategoryTotals, type TotalableLine } from "./category-totals";
import { groupInvoiceLines, OTHER_ITEMS_TITLE } from "./invoice-line-groups";
import { sumInvoiceTotals } from "./invoice-totals";
import { roundMoney } from "./pricing";

/**
 * B3: `categoryTotals` sums each `groupInvoiceLines` section's STORED line subtotals in integer cents (pre tax, pre levy).
 * Callers must still compare the sum to the stored invoice subtotal (see the JSDoc).
 */
type L = TotalableLine & { id: string };
const l = (
  id: string,
  label: string | null | undefined,
  subtotal: TotalableLine["subtotal"],
  systemKind?: string | null,
): L => ({ id, productCategoryLabel: label, subtotal, systemKind });
const sumOf = (rows: Array<{ subtotal: number }> | null) =>
  roundMoney((rows ?? []).reduce((s, r) => s + r.subtotal, 0));

describe("categoryTotals", () => {
  it("returns null for null/undefined/non-category grouping", () => {
    const lines = [l("a", "Beverages", 1)];
    expect(categoryTotals(lines, null)).toBeNull();
    expect(categoryTotals(lines, undefined)).toBeNull();
    expect(categoryTotals(lines, "flat")).toBeNull();
  });

  it("sums each section's stored subtotals in cents with no float drift (0.1+0.2 class)", () => {
    const out = categoryTotals([l("a", "Beverages", 0.1), l("b", "Beverages", "0.2")], "category");
    expect(out?.[0]?.subtotal).toBe(0.3);
    expect(out?.[0]?.lineCount).toBe(2);
  });

  it("section titles, keys, order and membership equal groupInvoiceLines", () => {
    const lines = [
      l("a", "Snacks", 1),
      l("b", "Beverages", 2),
      l("c", null, 3),
      l("d", " snacks ", 4),
    ];
    const grouped = groupInvoiceLines(lines, "category") ?? [];
    const totals = categoryTotals(lines, "category") ?? [];
    expect(totals.map((t) => [t.key, t.title, t.other, t.lineCount])).toEqual(
      grouped.map((g) => [g.key, g.title, g.other, g.lines.length]),
    );
  });

  it("blank-label lines total into one Other items section, last, NSF included", () => {
    const out = categoryTotals(
      [l("a", "", 1), l("n", null, 5, "NSF_FEE"), l("b", "Snacks", 2), l("c", "  ", 3)],
      "category",
    );
    expect(out?.map((t) => t.title)).toEqual(["Snacks", OTHER_ITEMS_TITLE]);
    expect(out?.[1]).toMatchObject({ other: true, lineCount: 3, subtotal: 9 });
  });

  it("a boxed line counts its stored subtotal, never qty times unit price", () => {
    const boxed = { ...l("a", "Snacks", "7.50"), qty: 3, unitPrice: 10 };
    expect(categoryTotals([boxed], "category")?.[0]?.subtotal).toBe(7.5);
  });

  it("negative and credit lines reduce their section; a section may total negative", () => {
    const out = categoryTotals(
      [l("a", "Snacks", 10), l("b", "Snacks", -4.25), l("c", "Credits", -2.5)],
      "category",
    );
    expect(out?.map((t) => t.subtotal)).toEqual([5.75, -2.5]);
  });

  it("a negative line in Other items reduces that section; sub-cent float drift rounds to the cent", () => {
    const out = categoryTotals(
      [l("a", "Snacks", 0.1), l("b", "Snacks", 0.2), l("c", null, 3), l("d", undefined, -4.5)],
      "category",
    );
    expect(out?.map((t) => [t.title, t.subtotal])).toEqual([
      ["Snacks", 0.3],
      [OTHER_ITEMS_TITLE, -1.5],
    ]);
    expect(sumOf(out)).toBe(-1.2);
  });

  it("sum of section totals equals sumInvoiceTotals subtotal", () => {
    const lines = [
      l("a", "Snacks", "10.10"),
      l("b", "Beverages", 0.2),
      l("c", null, 0.3),
      l("d", "snacks", -1.07),
      l("e", "Beverages", "3.333"),
    ];
    expect(sumOf(categoryTotals(lines, "category"))).toBe(
      sumInvoiceTotals(lines, { discountBase: "PRE_TAX" }).subtotal,
    );
  });

  it("case and whitespace variants of one label are one section total", () => {
    const out = categoryTotals([l("a", "Beverages", 10.1), l("b", "beverages ", 0.2)], "category");
    expect(out).toHaveLength(1);
    expect(out?.[0]).toMatchObject({ title: "Beverages", subtotal: 10.3, lineCount: 2 });
  });

  it("null/undefined/non-finite line subtotal counts as 0", () => {
    const out = categoryTotals(
      [
        l("a", "Snacks", null),
        l("b", "Snacks", undefined),
        l("c", "Snacks", "abc"),
        l("d", "Snacks", NaN),
        l("e", "Snacks", 2),
      ],
      "category",
    );
    expect(out?.[0]).toMatchObject({ subtotal: 2, lineCount: 5 });
  });

  it("does not mutate or reorder input", () => {
    const lines = [l("a", null, 1), l("b", "Snacks", 2)];
    const snapshot = JSON.stringify(lines);
    categoryTotals(lines, "category");
    expect(JSON.stringify(lines)).toBe(snapshot);
    expect(lines.map((x) => x.id)).toEqual(["a", "b"]);
  });

  it("never returns a section with zero lines (empty input, or no Other bucket)", () => {
    expect(categoryTotals([], "category")).toEqual([]);
    const out = categoryTotals([l("a", "Snacks", 1)], "category") ?? [];
    expect(out.every((t) => t.lineCount > 0)).toBe(true);
    expect(out.some((t) => t.other)).toBe(false);
  });
});

describe("reconcileCategoryTotals", () => {
  const lines = [l("a", "Beverages", 10.1), l("b", "Snacks", 5), l("c", "Beverages", -2.1)];

  it("returns null when not grouped by category", () => {
    expect(reconcileCategoryTotals(lines, null, 13)).toBeNull();
    expect(reconcileCategoryTotals(lines, "flat", 13)).toBeNull();
  });

  it("is reconciled when the signed section sum equals the stored subtotal, in cents", () => {
    const out = reconcileCategoryTotals(lines, "category", "13.00");
    expect(out?.reconciled).toBe(true);
    expect(out?.totals.map((t) => [t.title, t.subtotal])).toEqual([
      ["Beverages", 8],
      ["Snacks", 5],
    ]);
  });

  it("is not reconciled on a mismatch, a null, or a non-numeric stored subtotal", () => {
    expect(reconcileCategoryTotals(lines, "category", "13.01")?.reconciled).toBe(false);
    expect(reconcileCategoryTotals(lines, "category", null)?.reconciled).toBe(false);
    expect(reconcileCategoryTotals(lines, "category", "abc")?.reconciled).toBe(false);
  });

  it("is not reconciled for a negative stored subtotal (credit-only invoice prints no section totals)", () => {
    const out = reconcileCategoryTotals([l("a", "Returns", -4.5)], "category", -4.5);
    expect(out?.reconciled).toBe(false);
  });

  it("treats an empty or blank stored subtotal as missing, never as 0", () => {
    const zero = [l("a", "Beverages", 0)];
    expect(reconcileCategoryTotals(zero, "category", "")?.reconciled).toBe(false);
    expect(reconcileCategoryTotals(zero, "category", "  ")?.reconciled).toBe(false);
    expect(reconcileCategoryTotals(zero, "category", "0.00")?.reconciled).toBe(true);
  });
});
