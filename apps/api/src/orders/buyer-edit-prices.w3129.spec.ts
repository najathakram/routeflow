import { PriceType } from "@prisma/client";
import { buyerEditPrices, computeLineSubtotal, type PromotionRule } from "@routeflow/pricing";
import * as keep from "./buyer-replace-keep";

/** W-3129: the buyer page's figure before Save (`buyerEditPrices`) against the save's own pricing, to the cent. */

const BOGO: PromotionRule = {
  id: "b",
  type: "BUY_N_GET_M",
  value: 1,
  minQty: 2,
  scope: "CATEGORY",
  category: "Drinks",
};
const PERCENT: PromotionRule = { id: "p", type: "PERCENT", value: 10, scope: "ALL" };

interface Line {
  boxes: number;
  pieces?: number;
  /** Pack the line was sold in; the product's pack today is 12. */
  pack?: number;
  from?: number;
  price?: number;
  priceType?: PriceType;
  originalPrice?: number | null;
  free?: number;
}

const CASES: Array<[string, PromotionRule[], Line[]]> = [
  ["3 to 6 boxes under buy 2 get 1", [BOGO], [{ from: 3, boxes: 6, free: 1 }]],
  ["a line that never had a free box earns one", [BOGO], [{ from: 2, boxes: 3 }]],
  ["fewer boxes than before", [BOGO], [{ from: 6, boxes: 2, free: 2 }]],
  ["loose pieces", [BOGO], [{ from: 3, boxes: 3, pieces: 5, free: 1 }]],
  [
    "two lines of one product share the deal",
    [BOGO],
    [
      { from: 1, boxes: 2 },
      { from: 1, boxes: 1 },
    ],
  ],
  ["a repacked box line counts in its own pack", [BOGO], [{ from: 3, boxes: 6, pack: 6, free: 1 }]],
  ["a repacked line not moved", [BOGO], [{ from: 3, boxes: 3, pack: 6, free: 1 }]],
  [
    "an agreed price takes no deal",
    [BOGO],
    [{ from: 3, boxes: 6, priceType: PriceType.DISCOUNTED, originalPrice: 70 }],
  ],
  ["a deal that has ended", [], [{ from: 3, boxes: 6, free: 1 }]],
  [
    "the better of two deals, from the listed price",
    [BOGO, PERCENT],
    [{ from: 1, boxes: 2, price: 54, priceType: PriceType.PROMO, originalPrice: 60 }],
  ],
];

describe("buyerEditPrices matches the customer's save", () => {
  it.each(CASES)("%s", (_name, promos, lines) => {
    const product = { id: "p-1", category: "Drinks", pricePerUnit: 60, unitsPerBox: 12 };
    const stored = lines.map((l, i) => {
      const pack = l.pack ?? 12;
      return {
        id: `li-${i}`,
        productId: product.id,
        qty: (l.from ?? l.boxes) * pack + (l.pieces ?? 0),
        boxes: l.from ?? l.boxes,
        pieces: l.pieces ?? 0,
        unitsPerBox: pack,
        unitPrice: l.price ?? 60,
        priceType: l.priceType ?? PriceType.STANDARD,
        originalPrice: l.originalPrice ?? null,
        promoFreeUnits: l.free ?? null,
        unitLabel: null,
      };
    });
    const sent = lines.map((l, i) => l.boxes * stored[i].unitsPerBox + (l.pieces ?? 0));
    const items = stored.map((s, i) => ({
      productId: product.id,
      sourceLineId: s.id,
      qty: sent[i],
    }));
    const held = new Map(stored.map((s) => [s.id, s]));
    const products = new Map([[product.id, product]]);
    const groups = keep.planPromos(items, held, stored, products, new Set([product.id]), true);

    const page = buyerEditPrices(
      stored.map((s, i) => ({
        key: s.id,
        productId: product.id,
        category: product.category,
        qty: sent[i],
        unitsPerBox: s.unitsPerBox,
        boxSplit: true,
        unitPrice: s.unitPrice,
        priceType: s.priceType,
        originalPrice: s.originalPrice,
        stored: {
          qty: s.qty,
          units: s.boxes,
          free: Number(s.promoFreeUnits ?? 0),
          repacked: s.unitsPerBox !== 12,
        },
      })),
      promos,
    );

    items.forEach((item, i) => {
      const pack = stored[i].unitsPerBox;
      const boxes = Math.floor(sent[i] / pack);
      const split = { boxes, pieces: sent[i] % pack, unitsPerBox: pack };
      const { priced } = keep.priceReplacedLine({
        product,
        item,
        held,
        isBuyerEdit: true,
        groups,
        tier: 1,
        buyerPromos: promos,
        qtyPieces: sent[i],
        qtyUnits: boxes,
        stickyPrice: null,
        denomination: split,
      });
      const money = (p: { unitPrice: number; freeUnits: number }) =>
        computeLineSubtotal({ qty: sent[i], ...split, ...p });
      const shown = page.get(stored[i].id)!;
      expect([shown.freeUnits, money(shown)]).toEqual([priced.freeUnits, money(priced)]);
    });
  });
});
