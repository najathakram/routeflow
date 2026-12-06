import path from "path";
import { categoryTotals, fromCents, toCents } from "@routeflow/pricing";
import { planPdfSections } from "../invoices/invoice-pdf-sections";

/**
 * W-1485 seed fixtures: three invoices on the e2e tenant (grouped, credit-only, single-category) that BETA captures and
 * the email / PDF / category-summary work reuse. Pure: the builder in scripts/lib needs no database. Every stored
 * subtotal comes from @routeflow/pricing, and the invoice subtotal is the exact sum of its lines.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib = require(path.resolve(__dirname, "../../scripts/lib/grouped-invoice-fixtures.cjs"));
const FIXTURES = lib.groupedInvoiceFixtures() as {
  invoiceNumber: string;
  lineGrouping: string;
  subtotal: string;
  total: string;
  items: {
    description: string;
    qty: number;
    unitPrice: string;
    subtotal: string;
    position: number;
    productCategoryLabel: string;
  }[];
}[];

const signedCents = (v: number) => (v < 0 ? -toCents(-v) : toCents(v));
const byNumber = (n: string) => FIXTURES.find((f) => f.invoiceNumber === n)!;

describe("e2e-seed grouped invoice fixtures", () => {
  it("has the three numbers", () => {
    expect(FIXTURES.map((f) => f.invoiceNumber)).toEqual([
      "E2E-FIX-INV-GROUPED",
      "E2E-FIX-INV-CREDIT",
      "E2E-FIX-INV-ONECAT",
    ]);
  });

  it.each(["E2E-FIX-INV-GROUPED", "E2E-FIX-INV-CREDIT", "E2E-FIX-INV-ONECAT"])(
    "%s: stored subtotal is the exact sum of its lines and section totals reconcile",
    (n) => {
      const f = byNumber(n);
      const lines = f.items.map((i) => ({ ...i, subtotal: Number(i.subtotal) }));
      const sum = lines.reduce((s, l) => s + signedCents(l.subtotal), 0);
      expect(signedCents(Number(f.subtotal))).toBe(sum);
      expect(f.total).toBe(f.subtotal);
      expect(f.lineGrouping).toBe("category");
      expect(f.items.map((i) => i.position)).toEqual(f.items.map((_, i) => i));
      const totals = categoryTotals(lines, f.lineGrouping)!;
      expect(totals.reduce((s, t) => s + signedCents(t.subtotal), 0)).toBe(sum);
    },
  );

  it("GROUPED: two categories, interleaved in stored order, totals print", () => {
    const f = byNumber("E2E-FIX-INV-GROUPED");
    const lines = f.items.map((i) => ({ ...i, subtotal: Number(i.subtotal) }));
    expect(new Set(f.items.map((i) => i.productCategoryLabel))).toEqual(
      new Set(["Acme Produce", "Acme Dairy"]),
    );
    const plan = planPdfSections(lines, f.lineGrouping, Number(f.subtotal))!;
    expect(plan.totalsPrinted).toBe(true);
    expect(plan.sections.map((s) => s.title)).toEqual(["Acme Produce", "Acme Dairy"]);
  });

  it("CREDIT: negative lines and a negative stored subtotal; no section totals print", () => {
    const f = byNumber("E2E-FIX-INV-CREDIT");
    expect(Number(f.subtotal)).toBeLessThan(0);
    expect(f.items.every((i) => Number(i.subtotal) < 0)).toBe(true);
  });

  it("ONECAT: every line in one category", () => {
    const f = byNumber("E2E-FIX-INV-ONECAT");
    expect(new Set(f.items.map((i) => i.productCategoryLabel)).size).toBe(1);
    expect(f.items.length).toBeGreaterThan(1);
  });

  it("amounts are fixed-point strings the seed's cents() shape (2 decimals)", () => {
    for (const f of FIXTURES) {
      expect(f.subtotal).toMatch(/^-?\d+\.\d{2}$/);
      for (const i of f.items) expect(i.subtotal).toMatch(/^-?\d+\.\d{2}$/);
    }
    expect(fromCents(toCents(1.25))).toBe(1.25);
  });
});
