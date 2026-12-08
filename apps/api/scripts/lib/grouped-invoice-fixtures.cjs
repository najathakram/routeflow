/**
 * W-1485 seed fixtures: three category-grouped invoices on the e2e tenant, built from @routeflow/pricing so no sum is typed
 * by hand. Pure (no database): e2e-seed.js upserts what this returns; apps/api/src/common/e2e-seed-grouped-invoices.spec.ts
 * proves it reconciles. Placeholder categories only.
 *
 *  - E2E-FIX-INV-GROUPED: two categories, stored order interleaved (Produce, Dairy, Produce, Dairy).
 *  - E2E-FIX-INV-CREDIT: credit-only: negative lines, negative stored subtotal (section totals must not print).
 *  - E2E-FIX-INV-ONECAT: every line in one category.
 * `lineGrouping: "category"` is the value that turns grouping on (groupInvoiceLines).
 */
const {
  computeLineSubtotal,
  fromCents,
  toCents,
} = require("../../../../node_modules/@routeflow/pricing");

/** Signed whole cents: `toCents` refuses negatives, so the sign is carried separately. */
const signedCents = (v) => (v < 0 ? -toCents(-v) : toCents(v));
const money = (cents) => (cents / 100).toFixed(2);

/** One line: the stored subtotal comes from computeLineSubtotal on |unitPrice| and carries the sign of unitPrice. */
function line(position, productCategoryLabel, description, qty, unitPrice) {
  const magnitude = computeLineSubtotal({ unitPrice: Math.abs(unitPrice), qty });
  const signed = unitPrice < 0 ? -magnitude : magnitude;
  return {
    position,
    productCategoryLabel,
    description,
    qty,
    unitPrice: money(signedCents(unitPrice)),
    subtotal: money(signedCents(signed)),
  };
}

function invoice(invoiceNumber, items) {
  const subtotalCents = items.reduce((sum, i) => sum + signedCents(Number(i.subtotal)), 0);
  const subtotal = money(subtotalCents);
  return { invoiceNumber, lineGrouping: "category", subtotal, total: subtotal, items };
}

function groupedInvoiceFixtures() {
  return [
    invoice("E2E-FIX-INV-GROUPED", [
      line(0, "Acme Produce", "Acme Apples 5 lb bag", 3, 4.25),
      line(1, "Acme Dairy", "Acme Whole Milk 1 gal", 4, 2.35),
      line(2, "Acme Produce", "Acme Pears 3 lb bag", 2, 3.1),
      line(3, "Acme Dairy", "Acme Cheddar 8 oz", 1, 7.8),
    ]),
    invoice("E2E-FIX-INV-CREDIT", [
      line(0, "Acme Produce", "Acme Apples 5 lb bag (credit)", 2, -4.25),
      line(1, "Acme Dairy", "Acme Whole Milk 1 gal (credit)", 1, -2.35),
    ]),
    invoice("E2E-FIX-INV-ONECAT", [
      line(0, "Acme Bakery", "Acme Sourdough Loaf", 6, 5.5),
      line(1, "Acme Bakery", "Acme Dinner Rolls 12 ct", 4, 3.2),
      line(2, "Acme Bakery", "Acme Bagels 6 ct", 2, 4.75),
    ]),
  ];
}

module.exports = { groupedInvoiceFixtures, signedCents, fromCents };
