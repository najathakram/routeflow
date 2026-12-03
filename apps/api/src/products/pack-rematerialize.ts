import { NotFoundException } from "@nestjs/common";
import {
  DEFAULT_TIER_RULES,
  PACK_WRITE_PATH_COMPLETE,
  PricingRulesNotReadyError,
  materializePack,
  roundMoney,
} from "@routeflow/pricing";
import { pricingRulesNotReady } from "../common/pricing-rules-ready";
import { PRODUCT_SELECT, UNIT_PRICE_SELECT, packViewOf } from "./product-price-grid.service";

/**
 * W-930 slice 6 (SA-795 h, plan-w1504 Lens (b)): re-materialize a product's pack columns (`pricePerUnit`, `priceTier2-5`,
 * `packAuto`) from its ladder as it now stands, through `materializePack`. A writer that changed a unit row's price or
 * factor, or added or removed a priced level, calls this at the END of its transaction, holding `lockProductPack`: a
 * pack anchored on a unit row derives its Retail from that row, so the unit edit is a pack write.
 *
 * Writes only when a column changes (a pack-anchored ladder at 0% re-materializes to what is stored), then bumps
 * `priceRevision` as the price save does. A ladder that needs the complete write path while it is not complete is the
 * write path's own 409 (pricingRulesNotReady), never a silent skip.
 */
export async function rematerializePack(db: any, productId: string): Promise<boolean> {
  const product = await db.product.findFirst({ where: { id: productId }, select: PRODUCT_SELECT });
  if (!product) throw new NotFoundException("Product not found");
  const units: any[] = await db.productUnit.findMany({
    where: { productId },
    select: UNIT_PRICE_SELECT,
    orderBy: [{ sortOrder: "asc" }, { factorToBase: "asc" }],
  });
  const tierUnits = await db.productTierUnit.findMany({
    where: { productId },
    select: { tier: true, orderUnitRef: true },
  });
  const view = packViewOf(product, units, tierUnits);
  let pack;
  try {
    pack = materializePack(view, DEFAULT_TIER_RULES);
  } catch (e) {
    // Only while the gate is closed: a ladder that needs the complete write path is the write path's own 409.
    if (e instanceof PricingRulesNotReadyError && !PACK_WRITE_PATH_COMPLETE)
      throw pricingRulesNotReady();
    throw e;
  }
  const data = {
    pricePerUnit: roundMoney(pack.pricePerUnit),
    priceTier2: roundMoney(pack.priceTier2),
    priceTier3: roundMoney(pack.priceTier3),
    priceTier4: roundMoney(pack.priceTier4),
    priceTier5: roundMoney(pack.priceTier5),
    packAuto: pack.packAuto,
  };
  const same =
    (["pricePerUnit", "priceTier2", "priceTier3", "priceTier4", "priceTier5"] as const).every(
      (k) => roundMoney(Number(product[k])) === data[k],
    ) && (Math.trunc(Number(product.packAuto)) || 0) === data.packAuto;
  if (same) return false;
  await db.product.update({
    where: { id: productId },
    data: {
      pricePerUnit: data.pricePerUnit,
      priceTier2: data.priceTier2,
      priceTier3: data.priceTier3,
      priceTier4: data.priceTier4,
      priceTier5: data.priceTier5,
      packAuto: data.packAuto,
      priceRevision: { increment: 1 },
    },
  });
  return true;
}
