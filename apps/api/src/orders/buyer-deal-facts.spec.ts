import { PriceType } from "@prisma/client";
import type { PromotionRule } from "@routeflow/pricing";
import { BuyerController } from "../buyer/buyer.controller";
import * as keep from "./buyer-replace-keep";

/**
 * W-3129: the customer's order read says whether a deal may apply to a line (`earnsDeals`) and the product's category, so
 * the edit page counts the free units the save gives. Every row asks the save itself (`priceReplacedLine`) too.
 */
const BUY2: PromotionRule = {
  id: "b",
  type: "BUY_N_GET_M",
  value: 1,
  minQty: 2,
  scope: "CATEGORY",
  category: "Drinks",
};
const product = { id: "p-1", category: "Drinks", pricePerUnit: 60, unitsPerBox: null };
const REASON = "matched a rival quote";

const line = (over: object) => ({
  id: "li-1",
  productId: "p-1",
  qty: 2,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  unitPrice: 60,
  priceType: PriceType.STANDARD as PriceType,
  originalPrice: null as number | null,
  promoFreeUnits: null,
  unitLabel: null as string | null,
  overrideReason: null as string | null,
  overriddenBy: null as string | null,
  status: "PENDING",
  product: { id: "p-1", name: "Sample Cola", unit: "each", pricePerUnit: 60, averageCost: 31 },
  ...over,
});
type Line = ReturnType<typeof line>;
const staff = (priceType: PriceType, unitPrice: number, overrideReason: string | null = REASON) =>
  line({ priceType, unitPrice, originalPrice: 60, overrideReason, overriddenBy: "u-staff" });

/** GET /buyer/orders/:id through the real route; the database answers with the stored row. */
async function read(
  stored: Line,
  findMany = async () => [{ ...stored, product: { category: product.category } }],
) {
  const ordersService = {
    findOne: async () => ({ id: "ord-1", lineItems: [structuredClone(stored)] }),
    prisma: { forTenant: () => ({ orderItem: { findMany } }) },
  };
  const ctx = { customerId: "c-1", tenantId: "t-1", tenantSlug: "acme" };
  const order: any = await BuyerController.prototype.getOrder.call(
    { ordersService } as never,
    "ord-1",
    ctx,
  );
  return order.lineItems[0];
}

/** The free units the customer's save gives this line when it goes from 2 to 3. */
function savedFree(stored: Line): number {
  const item = { productId: "p-1", sourceLineId: "li-1", qty: 3 };
  const held = new Map([["li-1", stored]]);
  const products = new Map([["p-1", product]]);
  return keep.priceReplacedLine({
    product,
    item,
    held,
    isBuyerEdit: true,
    groups: keep.planPromos([item], held, [stored], products, new Set(), true),
    tier: 1,
    buyerPromos: [BUY2],
    qtyPieces: 3,
    qtyUnits: 3,
    stickyPrice: null,
    denomination: { boxes: null, pieces: null, unitsPerBox: 0 },
  }).priced.freeUnits;
}

describe("GET /buyer/orders/:id says whether a deal may apply to the line (W-3129)", () => {
  it.each<[string, Line, boolean]>([
    ["the list price", line({}), true],
    ["a price from a deal", line({ priceType: PriceType.PROMO, promoFreeUnits: 1 }), true],
    ["the customer's own tier", line({ priceType: PriceType.SPECIAL, originalPrice: 66 }), true],
    ["a special price staff set", staff(PriceType.SPECIAL, 50), false],
    ["a discount staff gave", staff(PriceType.DISCOUNTED, 50, null), false],
    ["above the list price", staff(PriceType.MANUAL, 70, null), false],
  ])("%s", async (_name, stored, earns) => {
    const shown = await read(stored);
    expect(shown).toMatchObject({ earnsDeals: earns, category: "Drinks" });
    expect(savedFree(stored)).toBe(earns ? 1 : 0);
  });

  it("a Case line is never on a deal", async () => {
    // changedUnitPrice reads more tables than this spec has; that read fails soft and leaves these two alone
    const shown = await read(line({ unitLabel: "Case", unitsPerBox: 12, boxes: 2, qty: 24 }));
    expect(shown).toMatchObject({ earnsDeals: false });
  });

  it("the reason, who set it and the list price stay with staff", async () => {
    const shown = await read(staff(PriceType.MANUAL, 70));
    expect(shown.earnsDeals).toBe(false);
    expect(shown).toMatchObject({ unitPrice: 70, priceType: "STANDARD", originalPrice: null });
    for (const key of ["overrideReason", "overriddenBy"]) expect(shown).not.toHaveProperty(key);
    expect(JSON.stringify(shown)).not.toMatch(
      /rival quote|u-staff|averageCost|pricePerUnit|"?60\b/,
    );
  });

  it("the order still loads when the two can't be read", async () => {
    const shown = await read(line({}), () => Promise.reject(new Error("down")));
    expect(shown).toMatchObject({ id: "li-1", unitPrice: 60 });
    expect(shown).not.toHaveProperty("earnsDeals");
  });
});
