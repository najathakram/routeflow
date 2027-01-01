import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { roundUnitCost } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { costFieldOf } from "./cost-audit";
import * as packs from "./pack-intro-undo";

/** The longest a product save may run (ProductsService.update): a line further than this from an answer isn't that save's. */
const SAVE_MAX_MS = 60_000;

type CostMeta = { [k in "before" | "after" | "extra"]?: Record<string, unknown> | null };
type CostLine = { entityId?: string | null; createdAt: Date; meta?: unknown };

/**
 * W-3902: a cost line's old figure in today's pieces (`putBack`), and whether its figures are per piece at all. A cost
 * follows its own answer when one was given, else the stock's. The line a pack save wrote itself has no put-back: marked
 * since W-3902; older, any standard cost line within one save's time of an answer that divided may be it, so none either.
 */
export function oldCostToday(line: CostLine, answers: readonly packs.PackIntroRow[]) {
  const { before, after, extra } = (line.meta ?? {}) as CostMeta;
  const away = (i: packs.PackIntroRow) => Math.abs(i.at.getTime() - line.createdAt.getTime());
  const own = answers.filter((i) => i.productId === line.entityId);
  const costs = own.map((i) => ({ ...i, reading: i.costAnswer ?? i.reading }));
  const divided = (i: packs.PackIntroRow) => [i.reading, i.costAnswer].includes("box");
  const unsure =
    extra?.packSave ||
    costs.some((i) => i.reading === "box" && away(i) === 0) ||
    ("standardCost" in (after ?? {}) &&
      own.some((i) => !i.marksCost && divided(i) && away(i) <= SAVE_MAX_MS));
  if (unsure) return { perPiece: false, putBack: null };
  const factor = packs.packFactor(packs.introsAfter(packs.boxIntrosIn(costs), line.createdAt));
  const was = before?.averageCost ?? before?.standardCost;
  const putBack = typeof was === "number" ? roundUnitCost(was / factor) : null;
  return { perPiece: factor === 1, putBack };
}

/** The cost Put back saves, from the stored line. Call it inside the save, after the product's lock: a pack save waits on it. */
export async function putBackCost(
  tx: Prisma.TransactionClient,
  tenantId: string,
  product: { id: string; costingMethod: string },
  asked: { putBackOf?: string; shownCost?: number },
): Promise<number> {
  const entity = { tenantId, entityType: "Product", entityId: product.id };
  const line = await tx.auditLog.findFirst({
    where: { id: asked.putBackOf, ...entity, action: "product.cost-changed" },
  });
  let now: number | undefined;
  // Set cost writes one cost, the costing method's: a line about the other one would put back the wrong one.
  if (line && costFieldOf(product.costingMethod) in ((line.meta as CostMeta)?.before ?? {})) {
    const { putBack } = oldCostToday(line, await packs.packIntrosOf(tx, product.id));
    if (putBack !== null && putBack === (asked.shownCost ?? putBack)) return putBack;
    now = putBack ?? undefined;
  }
  throw new ConflictException({
    code: API_ERROR_CODES.PRODUCT_CHANGED_CONCURRENTLY,
    message: "This cost can't be put back. Use Set cost to enter it.",
    putBack: now, // the figure to ask about instead, when there is one
  });
}
