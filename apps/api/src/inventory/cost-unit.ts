import { BadRequestException, ConflictException } from "@nestjs/common";
import { IsBoolean, IsInt, IsOptional, IsString, Min } from "class-validator";
import { Type } from "class-transformer";
import {
  buildLadderView,
  costFromLevel,
  costPerSellingUnit,
  costUnitAsk,
  isCaseCostSuspect,
  packFactorOf,
  roundMoney,
  type LadderProduct,
} from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";

/** W-2207: the unit fields of a cost write (mirrors `CostUnitFields` in @routeflow/types). All optional. */
export class CostUnitDto {
  /** "pack", "base" or a ProductUnit id. Absent: the figure is per piece, as before. */
  @IsOptional() @IsString() per?: string;
  @IsOptional() @IsInt() @Min(1) @Type(() => Number) expectedFactor?: number;
  @IsOptional() @IsBoolean() unitConfirmed?: boolean;
}

/** The slice of a transaction this reads; a Prisma tx client satisfies it. */
interface CostUnitDb {
  productUnit: { findMany(args: any): Promise<any[]> };
  stockMovement: { findFirst(args: any): Promise<{ unitCost: unknown } | null> };
}

/**
 * The piece cost a cost write stores. Call it INSIDE the write's lock, with the pack as the write leaves it (a pack
 * change in the same request included), so the factor is never read from before a pack edit. Without `per` the figure
 * is returned as sent (per piece, today's contract). With `per`: a stale `expectedFactor` is a 409 COST_UNIT_STALE; a
 * figure that looks like the other unit is a 409 COST_UNIT_CHECK unless `unitConfirmed`.
 */
export async function pieceCostForWrite(
  db: CostUnitDb,
  // `pack`: a product row (or the pack fields a create gives it); prices may be Prisma Decimals.
  p: { productId: string | null; pack: object; cost: unknown; fields: CostUnitDto },
): Promise<number> {
  const { fields } = p;
  if (fields.per === undefined) return Number(p.cost);
  const typed = typeof p.cost === "string" && p.cost.trim() !== "" ? Number(p.cost) : p.cost;
  if (typeof typed !== "number" || !Number.isFinite(typed) || typed < 0) {
    throw new BadRequestException("The cost must be a number, 0 or more.");
  }
  const units = p.productId
    ? await db.productUnit.findMany({
        where: { productId: p.productId },
        select: {
          id: true,
          label: true,
          factorToBase: true,
          price: true,
          priceTier2: true,
          priceTier3: true,
          priceTier4: true,
          priceTier5: true,
        },
        orderBy: [{ sortOrder: "asc" }, { factorToBase: "asc" }],
      })
    : [];
  const ladderPack = p.pack as LadderProduct;
  const row = buildLadderView(ladderPack, units).rows.find((r) => r.ref === fields.per);
  if (!row) throw new BadRequestException("That size is not one of this product's sizes.");
  if (fields.expectedFactor !== undefined && fields.expectedFactor !== row.factor) {
    throw new ConflictException({
      code: API_ERROR_CODES.COST_UNIT_STALE,
      message: "This product's size changed. Reload and enter the cost again.",
    });
  }
  const pieceCost = costFromLevel(String(typed), row.factor);

  // The ask is about the pack vs the piece. Another ladder size (an inner, a pallet) is never asked.
  const pack = packFactorOf(ladderPack);
  const perPiece = row.factor === 1;
  if (pack > 1 && (perPiece || row.factor === pack) && !fields.unitConfirmed && pieceCost > 0) {
    const last = p.productId
      ? await db.stockMovement.findFirst({
          where: {
            productId: p.productId,
            type: "PURCHASE",
            quantity: { gt: 0 },
            unitCost: { gt: 0 },
          },
          orderBy: [{ effectiveAt: "desc" }, { createdAt: "desc" }],
          select: { unitCost: true },
        })
      : null;
    const lastCost = last ? Number(last.unitCost) : null;
    const levelPrice = Number(ladderPack.pricePerUnit);
    // "Above 2x the price" only judges a figure typed per piece; a per-pack figure is judged by the last bill alone,
    // and a last bill that is itself above 2x the price is the booking error being repaired, so it is no anchor.
    const ask = costUnitAsk({
      pieceCost,
      factor: pack,
      levelPrice: perPiece ? levelPrice : undefined,
      lastReceivePieceCost:
        !perPiece && lastCost && isCaseCostSuspect(lastCost * pack, levelPrice) ? null : lastCost,
    });
    if (ask) {
      throw new ConflictException({
        code: API_ERROR_CODES.COST_UNIT_CHECK,
        message: "Is this the cost of one piece or of a whole pack?",
        asTyped: roundMoney(costPerSellingUnit(ask.asTyped, pack)),
        alt: roundMoney(costPerSellingUnit(ask.alt, pack)),
        factor: pack,
      });
    }
  }
  return pieceCost;
}
