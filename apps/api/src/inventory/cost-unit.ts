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
  type LadderUnit,
  type LadderViewUnit,
} from "@routeflow/pricing";
import { loadUnitLadders } from "../orders/unit-line-build";
import { API_ERROR_CODES } from "../common/api-error-codes";

/** W-2207: the unit fields of a cost write (mirrors `CostUnitFields` in @routeflow/types). All optional. */
export class CostUnitDto {
  /** "pack", "base" or a ProductUnit id. Absent: the figure is per piece, as before. */
  @IsOptional() @IsString() per?: string;
  @IsOptional() @IsInt() @Min(1) @Type(() => Number) expectedFactor?: number;
  @IsOptional() @IsBoolean() unitConfirmed?: boolean;
}

const PRICED_PURCHASE = { type: "PURCHASE", quantity: { gt: 0 }, unitCost: { gt: 0 } };

/** The slice of a transaction this reads; a Prisma tx client satisfies it. */
interface CostUnitDb {
  productUnit: { findMany(args: any): Promise<any[]> };
  stockMovement: { findFirst(args: any): Promise<{ unitCost: unknown } | null> };
}

/**
 * The piece cost a cost write stores. Call it INSIDE the write's lock, with the pack as the write leaves it (a pack
 * change in the same request included), so the factor is never read from before a pack edit. Without `per` the figure
 * is returned as sent (per piece, today's contract). With `per`: a figure for one piece (`base`, or a size that held one)
 * is a piece cost whatever happened to the pack; another size that changed or is gone is a 409 COST_UNIT_STALE; a
 * figure that looks like the other unit is a 409 COST_UNIT_CHECK unless `unitConfirmed`.
 */
export async function pieceCostForWrite(
  db: CostUnitDb,
  // `pack`: a product row (or the pack fields a create gives it); prices may be Prisma Decimals.
  // `known`: the sizes, and whether it was ever bought, when the caller already read them for many products at once.
  p: {
    productId: string | null;
    pack: object;
    cost: unknown;
    fields: CostUnitDto;
    known?: { units: LadderUnit[]; bought: boolean };
  },
): Promise<number> {
  const { fields } = p;
  if (fields.per === undefined) return Number(p.cost);
  const typed = typeof p.cost === "string" && p.cost.trim() !== "" ? Number(p.cost) : p.cost;
  if (typeof typed !== "number" || !Number.isFinite(typed) || typed < 0) {
    throw new BadRequestException("The cost must be a number, 0 or more.");
  }
  // The one ladder loader (a create has no product yet, so no rows).
  const units = (p.known?.units ??
    (p.productId
      ? ((await loadUnitLadders(db, [p.productId])).get(p.productId) ?? [])
      : [])) as LadderViewUnit[];
  const ladderPack = p.pack as LadderProduct;
  const expected = fields.expectedFactor;
  // A size the ladder hides (its label is now the pack's own word) is still the size its id names.
  const factor =
    fields.per === "base" || expected === 1
      ? 1
      : (buildLadderView(ladderPack, units).rows.find((r) => r.ref === fields.per)?.factor ??
        units.find((u) => u.id === fields.per)?.factorToBase);
  if (factor === undefined && expected === undefined) {
    throw new BadRequestException("That size is not one of this product's sizes.");
  }
  if (factor === undefined || (expected !== undefined && expected !== factor)) {
    throw new ConflictException({
      code: API_ERROR_CODES.COST_UNIT_STALE,
      message: "This product's size changed. Reload and enter the cost again.",
      factor: factor ?? null,
    });
  }
  const pieceCost = costFromLevel(String(typed), factor);

  // The ask is about the pack vs the piece. Another ladder size (an inner, a pallet) is never asked.
  const pack = packFactorOf(ladderPack);
  const perPiece = factor === 1;
  if (pack > 1 && (perPiece || factor === pack) && !fields.unitConfirmed && pieceCost > 0) {
    const last =
      p.productId && p.known?.bought !== false
        ? await db.stockMovement.findFirst({
            where: { productId: p.productId, ...PRICED_PURCHASE },
            orderBy: [{ effectiveAt: "desc" }, { createdAt: "desc" }],
            select: { unitCost: true },
          })
        : null;
    const lastCost = last ? Number(last.unitCost) : null;
    const levelPrice = Number(ladderPack.pricePerUnit);
    // "Above the price of one piece" only judges a figure typed per piece; a per-pack figure is judged by the last bill
    // alone, and a last bill that is itself above 2x the price is the booking error being repaired, so it is no anchor.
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

/**
 * Bulk Set cost (W-3298): the piece cost of every row that names its unit, all read under the write's lock before any
 * row is written. The rows that need the person come back in `rows` (`BulkSetCostResult` in @routeflow/types) and are
 * left out of the write; they never hold up the others.
 */
export async function pieceCostsForBulk(
  db: CostUnitDb & {
    product: { findMany(args: any): Promise<any[]> };
    stockMovement: { findMany(args: any): Promise<any[]> };
  },
  items: ReadonlyArray<{ productId: string; unitCost: number } & CostUnitDto>,
): Promise<{ costs: Map<string, number>; rows: { productId: string }[] }> {
  const named = items.filter((i) => i.per !== undefined);
  const costs = new Map<string, number>();
  const rows: { productId: string }[] = [];
  if (named.length === 0) return { costs, rows };
  const ids = named.map((i) => i.productId);
  const packs = new Map(
    (await db.product.findMany({ where: { id: { in: ids } } })).map((p) => [p.id as string, p]),
  );
  const ladders = await loadUnitLadders(db, ids);
  // Most of these were never bought: ask once who was, so a long list costs no read per row.
  const bought = new Set(
    (
      await db.stockMovement.findMany({
        where: { productId: { in: ids }, ...PRICED_PURCHASE },
        select: { productId: true },
        distinct: ["productId"],
      })
    ).map((m) => m.productId as string),
  );
  for (const { productId, unitCost, ...fields } of named) {
    try {
      const cost = await pieceCostForWrite(db, {
        productId,
        pack: packs.get(productId),
        cost: unitCost,
        fields,
        known: { units: ladders.get(productId) ?? [], bought: bought.has(productId) },
      });
      costs.set(productId, cost);
    } catch (e) {
      if (!(e instanceof ConflictException)) throw e;
      rows.push({ productId, ...(e.getResponse() as object) });
    }
  }
  return { costs, rows };
}
