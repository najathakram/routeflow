/**
 * W-989: the real `DISCOUNT_PRE_TAX_FROM` is now a fixed instant, and `discountModeOf` refuses a document with no
 * `createdAt`. The ~120 api suites that mock their orders / invoices / estimates as bare fixtures were written while the
 * constant was `null` and test something else (stock, locks, due dates, tenancy); they stay on the LEGACY mode they were
 * written against. Every suite that tests a mode sets the cutover itself (`withDiscountCutover`, a `jest.mock` of
 * `@routeflow/pricing` in the file), which replaces this default. The real constant is pinned in packages/pricing.
 *
 * The `*.db.spec.ts` lane is NOT dark: it runs real loaders against a real database, which is where a loader that misses
 * `DISCOUNT_SOURCE_SELECT` shows (update-from-order did). It reads the real constant.
 *
 * A .cjs on purpose: a .ts file at the api root would join `nest build`'s program and move dist/main.js to dist/src/main.js.
 */
jest.mock("@routeflow/pricing", () => ({
  ...jest.requireActual("@routeflow/pricing"),
  get DISCOUNT_PRE_TAX_FROM() {
    const real = jest.requireActual("@routeflow/pricing");
    return /\.db\.spec\.ts$/.test(expect.getState().testPath ?? "")
      ? real.DISCOUNT_PRE_TAX_FROM
      : null;
  },
}));
