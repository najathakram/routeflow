import { underCutover } from "./testing/discount-cutover"; // FIRST: it registers the @routeflow/pricing mock
import { discountModeOf, stampDiscountMode } from "./discount-tax-mode";

/**
 * W-989: a new document reads its mode and stores its createdAt from ONE instant. A create that straddles the cutover (the
 * mode read 1 ms before it, the insert after it) must still store a createdAt that `discountModeOf` maps to the same mode.
 */
const CUT = new Date("2026-12-09T00:00:00.000Z");

describe("stampDiscountMode (W-989)", () => {
  afterEach(() => jest.useRealTimers());

  it("at 1 ms before the cutover: LEGACY, and the stored createdAt reads LEGACY too", async () => {
    await underCutover(CUT, () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(CUT.getTime() - 1));
      const stamp = stampDiscountMode();
      jest.setSystemTime(new Date(CUT.getTime() + 5)); // the insert happens after the boundary
      expect(stamp.discountMode).toBe("LEGACY_POST_TAX");
      expect(stamp.createdAt.getTime()).toBe(CUT.getTime() - 1); // NOT the later clock / DB default
      expect(discountModeOf({ createdAt: stamp.createdAt })).toBe(stamp.discountMode);
    });
  });

  it("at the cutover: PRE_TAX, and the stored createdAt reads PRE_TAX too", async () => {
    await underCutover(CUT, () => {
      const stamp = stampDiscountMode(CUT);
      expect(stamp.discountMode).toBe("PRE_TAX");
      expect(discountModeOf({ createdAt: stamp.createdAt })).toBe(stamp.discountMode);
    });
  });

  it("always agrees, for a sweep of instants around the boundary", async () => {
    await underCutover(CUT, () => {
      for (const d of [-2000, -1, 0, 1, 2000]) {
        const s = stampDiscountMode(new Date(CUT.getTime() + d));
        expect(discountModeOf({ createdAt: s.createdAt })).toBe(s.discountMode);
      }
    });
  });
});
