import { readFileSync } from "fs";
import { join } from "path";

// RN screens aren't renderable in this jest lane (pure-logic only), so the wiring is source-pinned:
// both invoice detail screens must route their line list through invoiceDisplayRows (W-1485 R7/R8, SA-1308),
// which returns the flat stored-order list for an ungrouped invoice and heading + item rows for a grouped one.
describe.each([
  ["operator", "app/(operator)/(tabs)/invoices/[id].tsx"],
  ["customer", "app/(customer)/invoices/[id].tsx"],
])("%s invoice detail: category headings (W-1485)", (_name, rel) => {
  const src = readFileSync(join(__dirname, "..", rel), "utf8");

  it("imports invoiceDisplayRows from the local helper", () => {
    expect(src).toMatch(
      /import\s*\{[^}]*invoiceDisplayRows[^}]*\}\s*from\s*"(\.\.\/)+lib\/invoice-line-sections"/,
    );
  });

  it("builds the rows from the invoice's frozen lineGrouping, not a fresh sort", () => {
    expect(src).toMatch(/invoiceDisplayRows\(\s*invoice\.items,\s*invoice\.lineGrouping\s*\)/);
  });

  it("renders a heading row for kind === 'heading'", () => {
    expect(src).toMatch(/row\.kind === "heading"/);
    expect(src).toMatch(/row\.label/);
  });

  it("does not re-implement grouping or sort the lines", () => {
    expect(src).not.toMatch(/groupInvoiceLines/);
    expect(src).not.toMatch(/productCategoryLabel/);
  });
});
