import { NotFoundException } from "@nestjs/common";
import {
  DEFAULT_TIER_RULES,
  PACK_WRITE_PATH_COMPLETE,
  PricingRulesNotReadyError,
  materializePack,
  priceAuthority,
  roundMoney,
  type PriceAuthorityMode,
  type PriceAuthorityProduct,
} from "@routeflow/pricing";
import { pricingRulesNotReady } from "../common/pricing-rules-ready";
import { lockFamilyRow, propagateFamilyPrice } from "./family-price";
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
 *
 * plan-w1504 R-1315: one branch on `priceAuthority(subject, mode, "base")`, the answer the write path's
 * `assertNotGoverned` gives. The caller passes `loadPack(...).governed` and the mode; nothing is re-derived here.
 *   - "family" (a family-linked recipe, mode on, no override): the unit write stands (row 749, "keep structure, drop
 *     prices"); nothing is re-materialized, the five columns stay the family's copy and `propagateFamilyPrice` stays
 *     their only writer.
 *   - "family-page" (the FAMILY itself): re-materialize, then in the same tx, only when a price column changed, take
 *     the family row and propagate (pack lock -> family row -> recipes, as the family save), in mode ON only. Variants are
 *     not moved. In mode off a FAMILY is case 3: its own pack re-materializes and nothing propagates.
 *   - "own" (STANDARD, every VARIANT, a recipe with the override, anything in mode off): re-materialize.
 */
export async function rematerializePack(
  db: any,
  productId: string,
  ctx: { subject: PriceAuthorityProduct; mode: PriceAuthorityMode; tenantId: string },
): Promise<boolean> {
  const authority = priceAuthority(ctx.subject, ctx.mode, "base");
  if (authority === "family") return false;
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
  const pricesSame = PACK_PRICE_COLUMNS.every((k) => roundMoney(Number(product[k])) === data[k]);
  if (pricesSame && (Math.trunc(Number(product.packAuto)) || 0) === data.packAuto) return false;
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
  // Mode off: the family save propagates nothing ("Off = nothing runs"), so neither does a unit edit; the FAMILY's own
  // pack re-materializes as case 3.
  if (authority === "family-page" && ctx.mode === "on" && !pricesSame) {
    await lockFamilyRow(db, ctx.tenantId, productId);
    await propagateFamilyPrice(db, { tenantId: ctx.tenantId, familyId: productId });
  }
  return true;
}

const PACK_PRICE_COLUMNS = [
  "pricePerUnit",
  "priceTier2",
  "priceTier3",
  "priceTier4",
  "priceTier5",
] as const;
