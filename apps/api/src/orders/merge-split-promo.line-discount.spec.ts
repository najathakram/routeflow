import { PriceType } from "@prisma/client";
import { allocateSplitFreeUnits } from "./merge-split-promo";

/** W-3647: 10 + 1 free, two lines of one product at 10.00; the free unit moves onto a line that keeps 5.00 off. */
it("a merge that moves free units keeps each line's discount", () => {
  const promo: any = {
    id: "bogo",
    type: "BUY_N_GET_M",
    value: 1,
    scope: "ALL",
    minQty: 10,
  };
  const line = (id: string, more = {}): any => ({
    id,
    productId: "p",
    qty: 6,
    boxes: null,
    pieces: null,
    unitsPerBox: null,
    unitPrice: 10,
    subtotal: 55,
    fullDiscount: 5, // read from its record before the merge (merge-lock-recheck.ts)
    promoFreeUnits: null,
    priceType: PriceType.STANDARD,
    originalPrice: null,
    overriddenBy: null,
    ...more,
  });
  const created: any = { kind: "create", full: 5, data: line("new", { id: undefined }) };
  const opts = { promos: [promo], canEarnNew: true, categoryFor: () => null };
  // the free unit goes to the oldest line: the one the merge never wrote
  const [, own] = allocateSplitFreeUnits([created], [line("own")], opts) as any[];
  expect(own.data).toMatchObject({ promoFreeUnits: 1, subtotal: 45 });
  // and to a line the merge wrote
  const [a] = allocateSplitFreeUnits([created, structuredClone(created)], [], opts) as any[];
  expect(a.data).toMatchObject({ promoFreeUnits: 1, subtotal: 45 });
});
