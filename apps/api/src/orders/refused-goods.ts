import { MovementType, type Prisma } from "@prisma/client";
import { isMarkedNote } from "../inventory/stock-mark";

/** In the note of the two rows for pieces added to stock since: a later delete reads it, so each added piece counts once. */
export const ADDED = "already added to stock since they left, not added again";
export const COUNTED = "not added again: the product was counted after they left";
const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * W-3410: what deleting a refused order gives back, per product: `give`, never more than the order's own stock rows took
 * (a merge moves no rows, a box size answered later changes what a line says). Pieces somebody added since the goods
 * left are in the stock already (`added`). If somebody typed the product's stock since then (Set count or a line of a
 * stock count, open ones too), that figure stands and the rest is `counted`. Call it under the products' lock.
 */
export async function refusedGiveBack(
  tx: Prisma.TransactionClient,
  orderReference: string,
  wanted: ReadonlyMap<string, number>,
): Promise<Map<string, { give: number; added: number; counted: number }>> {
  const productId = { in: [...wanted.keys()] };
  const orderBy = [{ createdAt: "asc" as const }, { id: "asc" as const }];
  const rows = await tx.stockMovement.findMany({
    where: {
      productId,
      OR: [
        { type: MovementType.ADJUSTMENT },
        { type: MovementType.PURCHASE, supplierId: null, quantity: { gt: 0 } },
      ],
    },
    orderBy,
  });
  const usedRows = rows.filter((r) => Number(r.quantity) < 0 && r.notes?.endsWith(ADDED));
  const references = [orderReference, ...usedRows.flatMap((r) => r.reference ?? [])];
  const sales = await tx.stockMovement.findMany({
    where: { productId, type: MovementType.SALE, reference: { in: references } },
    orderBy,
  });
  const lines = await tx.stockCountLine.findMany({
    where: { productId, mode: "REPLACE", session: { status: { not: "DISCARDED" } } },
  });
  const fits = await tx.auditLog.findMany({
    where: { action: "stock.counted", entityType: "Product", entityId: productId },
  });

  const out = new Map<string, { give: number; added: number; counted: number }>();
  for (const [id, want] of wanted) {
    const of = <T extends { productId: string }>(list: T[]) =>
      list.filter((r) => r.productId === id);
    const own = of(sales).filter((r) => r.reference === orderReference);
    const pieces = Math.min(want, -own.reduce((n, r) => n + Number(r.quantity), 0));
    if (!(pieces > 0)) {
      out.set(id, { give: 0, added: 0, counted: 0 });
      continue;
    }
    const left = own[0].createdAt;
    const isCount = (r: { notes: string | null }) =>
      /mode=REPLACE counted=\S+$/.test(r.notes ?? "");
    const typed = [
      ...of(rows)
        .filter(isCount)
        .map((r) => r.createdAt),
      ...of(lines).map((l) => l.updatedAt),
      ...fits.filter((a) => a.entityId === id).map((a) => a.createdAt),
    ].some((at) => at > left);
    const adds = of(rows)
      .filter((r) => Number(r.quantity) > 0 && !isCount(r) && !isMarkedNote(r.notes))
      .map((r) => ({ at: r.createdAt, pieces: Number(r.quantity) }));
    // What another refused order used up, the oldest first.
    for (const u of of(usedRows)) {
      const theirs = of(sales).filter((r) => r.reference === u.reference);
      // Only beside the order's own row with that note: a person can type these words in the note of an Adjust.
      if (!theirs.some((r) => r.notes === u.notes)) continue;
      const from = theirs[0].createdAt;
      let n = -Number(u.quantity);
      for (const a of adds) {
        if (a.at <= from || a.at > u.createdAt) continue;
        const k = Math.min(n, a.pieces);
        a.pieces = round3(a.pieces - k);
        n = round3(n - k);
      }
    }
    const since = adds.reduce((n, a) => n + (a.at > left ? a.pieces : 0), 0);
    const added = round3(Math.min(pieces, since));
    const rest = round3(pieces - added);
    out.set(id, { give: typed ? 0 : rest, added, counted: typed ? rest : 0 });
  }
  return out;
}
