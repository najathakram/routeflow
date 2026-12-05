/**
 * C-10 (SA-1141 R7): a NEW mobile invoice or sale previews with the base the server stamps now; an EXISTING invoice with
 * the server's wire field. The cutover constant is flipped to a past instant here; production stays null (dark).
 */
let mockFrom: Date | null = null;
jest.mock("@routeflow/pricing", () => ({
  ...jest.requireActual("@routeflow/pricing"),
  get DISCOUNT_PRE_TAX_FROM() {
    return mockFrom;
  },
}));

import { newDocumentDiscountBase, wireDiscountBase } from "../lib/discount-tax-base";

describe("C-10: mobile discount tax base", () => {
  afterEach(() => {
    mockFrom = null;
  });

  it("PIN-C10-new-dark: while the cutover is dark, a new invoice is LEGACY", () => {
    expect(newDocumentDiscountBase(new Date("2099-01-01T00:00:00Z"))).toBe("LEGACY_POST_TAX");
  });

  it("PIN-C10-new-flipped: after the cutover, a new invoice is PRE_TAX", () => {
    mockFrom = new Date("2026-01-01T00:00:00Z");
    expect(newDocumentDiscountBase(new Date("2026-12-01T00:00:00Z"))).toBe("PRE_TAX");
  });

  it("PIN-C10-wire: an existing invoice keeps its wire field; a missing one is LEGACY, never the clock", () => {
    mockFrom = new Date("2026-01-01T00:00:00Z");
    expect(wireDiscountBase("PRE_TAX")).toBe("PRE_TAX");
    expect(wireDiscountBase("LEGACY_POST_TAX")).toBe("LEGACY_POST_TAX");
    expect(wireDiscountBase(undefined)).toBe("LEGACY_POST_TAX");
    expect(wireDiscountBase(null)).toBe("LEGACY_POST_TAX");
  });
});
