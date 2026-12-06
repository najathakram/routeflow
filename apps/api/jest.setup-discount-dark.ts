/**
 * W-989: the real `DISCOUNT_PRE_TAX_FROM` is now a fixed instant, and `discountModeOf` refuses a document with no
 * `createdAt`. The ~120 api suites that mock their orders / invoices / estimates as bare fixtures were written while the
 * constant was `null` and test something else (stock, locks, due dates, tenancy); they stay on the LEGACY mode they were
 * written against. Every suite that tests a mode sets the cutover itself (`withDiscountCutover`, a `jest.mock` of
 * `@routeflow/pricing` in the file), which replaces this default. The real constant is pinned in packages/pricing.
 */
jest.mock("@routeflow/pricing", () => ({
  ...jest.requireActual<typeof import("@routeflow/pricing")>("@routeflow/pricing"),
  get DISCOUNT_PRE_TAX_FROM() {
    return null;
  },
}));
