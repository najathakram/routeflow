import { MovementType, type Prisma } from "@prisma/client";
import { STOCK_COUNT_REFERENCE_PREFIX } from "../inventory/stock-count-commit";
import { isMarkedNote } from "../inventory/stock-mark";

/** A stock figure a person typed: when, and how many pieces it found (+) or missed (-) against RouteFlow's figure. */
export interface TypedCount {
  at: Date;
  diff: number;
  session?: string;
  /** The count this one corrects ("Amend"). */
  amends?: string | null;
}
/** Found pieces an order took off its own give-back. Only pieces found since its goods `left` can be its goods. */
export interface UsedFound {
  at: Date;
  pieces: number;
  left: Date;
}

/** In the note of the rows that used up pieces put back by hand; without it they used up pieces a count found. */
export const BY_HAND = "already put back by hand";
const ONE_LOOK_MS = 60 * 60_000;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * W-3410: the pieces typed counts of one product found and no order has used, oldest first. Two counts are one look when
 * the later was typed within an hour after the one before it, or is its Amend: in one look what one count found and the
 * other missed cancels out, so a mistyped figure that was put right found nothing.
 */
export function unusedFound(counts: TypedCount[], used: UsedFound[]) {
  const found: Array<{ at: Date; pieces: number; look: number }> = [];
  let look = 0;
  let missed = 0;
  let last: TypedCount | undefined;
  /** Takes up to `n` pieces off `from`, in its order; returns what is left of `n`. */
  const takeOff = (n: number, from: typeof found) => {
    for (const f of from) {
      const k = Math.min(n, f.pieces);
      f.pieces = round3(f.pieces - k);
      n = round3(n - k);
    }
    return n;
  };
  for (const e of [...counts, ...used].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    if ("pieces" in e) {
      takeOff(
        e.pieces,
        found.filter((f) => f.at > e.left),
      );
      continue;
    }
    const soon = last && e.at.getTime() - last.at.getTime() <= ONE_LOOK_MS;
    if (!soon && !(e.amends && e.amends === last?.session)) {
      look += 1;
      missed = 0;
    }
    last = e;
    // The newest first: a figure is put right after it was mistyped, not after an older, good one.
    const thisLook = found.filter((f) => f.look === look).reverse();
    const covered = Math.min(Math.max(e.diff, 0), missed);
    missed = round3(missed - covered + takeOff(Math.max(-e.diff, 0), thisLook));
    if (e.diff > covered) found.push({ at: e.at, pieces: round3(e.diff - covered), look });
  }
  return found.filter((f) => f.pieces > 0);
}

/** When the last `back` pieces these rows took out left the shelf (all of them if not given). Undefined: no row says it. */
function leftAt(rows: Array<{ quantity: unknown; createdAt: Date }>, back?: number) {
  const total = rows.reduce((sum, r) => sum - Number(r.quantity), 0);
  const stay = back == null ? 0 : round3(total - back);
  let out = 0;
  let at: Date | undefined;
  for (const r of rows) {
    const next = round3(out - Number(r.quantity));
    if (out <= stay && next > stay) at = r.createdAt;
    out = next;
  }
  return at;
}

/**
 * W-3410: pieces per product that a person's count has found since the goods an order now gives back (`back`) left,
 * each found piece once. They are in the stock figure already, so giving the goods back must not add them again. A
 * count is a figure typed as the new stock (Set count, a count line in REPLACE, open ones too), at the time it was
 * typed. "Add", Adjust, a stock file and lines RouteFlow copied into a correction are not counts. They are `added`, as
 * is a restock without a supplier: only the delete of a refused order asks for them, because for that order people had
 * to put the goods back themselves. Call it under the products' lock.
 */
export async function foundSinceGoodsLeft(
  tx: Prisma.TransactionClient,
  orderId: string,
  orderReference: string,
  back: ReadonlyMap<string, number>,
): Promise<Map<string, { found: number; added: number }>> {
  const productId = { in: [...back.keys()] };
  const orderBy = [{ createdAt: "asc" as const }, { id: "asc" as const }];
  const lines = await tx.stockCountLine.findMany({
    where: { productId, mode: "REPLACE", session: { status: { not: "DISCARDED" } } },
    include: { session: true },
  });
  const fits = await tx.auditLog.findMany({
    where: { action: "stock.counted", entityType: "Product", entityId: productId },
  });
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
  const isCount = (r: (typeof rows)[number]) =>
    (r.reference === "PRODUCT_COUNT" || !!r.reference?.startsWith(STOCK_COUNT_REFERENCE_PREFIX)) &&
    /mode=REPLACE counted=\S+$/.test(r.notes ?? "");
  const usedRows = rows.filter((r) => isMarkedNote(r.notes) && Number(r.quantity) < 0);
  const references = [orderReference, ...usedRows.flatMap((r) => r.reference ?? [])];
  const sales = await tx.stockMovement.findMany({
    where: { productId, type: MovementType.SALE, reference: { in: references } },
    orderBy,
  });
  const order = await tx.order.findUnique({ where: { id: orderId }, select: { createdAt: true } });
  const sessions = new Set(lines.map((l) => STOCK_COUNT_REFERENCE_PREFIX + l.sessionId));

  const out = new Map<string, { found: number; added: number }>();
  for (const [id, pieces] of back) {
    const salesOf = (reference: string | null, before?: Date) =>
      sales.filter(
        (r) => r.productId === id && r.reference === reference && (!before || r.createdAt < before),
      );
    const counts: TypedCount[] = fits
      .filter((a) => a.entityId === id)
      .map((a) => ({ at: a.createdAt, diff: 0 }));
    for (const { session, ...l } of lines) {
      const copied = session.amendsSessionId != null || !!session.seedPlannedLines;
      // A line RouteFlow copied is a count only once a person has typed it again.
      if (
        l.productId === id &&
        !(copied && l.updatedAt <= (session.seedCompletedAt ?? l.createdAt))
      )
        counts.push({
          at: l.updatedAt,
          diff: round3(Number(l.countedQty) - Number(l.expectedQty)),
          session: l.sessionId,
          amends: session.amendsSessionId,
        });
    }
    // A session's own rows carry the time it was saved; its lines above say when the figure was typed.
    for (const r of rows)
      if (r.productId === id && isCount(r) && !sessions.has(r.reference ?? ""))
        counts.push({ at: r.createdAt, diff: Number(r.quantity) });
    const adds = rows
      .filter((r) => r.productId === id && !isCount(r) && !isMarkedNote(r.notes))
      .map((r) => ({ at: r.createdAt, diff: Number(r.quantity) }))
      .filter((r) => r.diff > 0);
    // Only beside the order's own row with that note: a person can type the mark in the note of an Adjust.
    const used = (byHand: boolean) =>
      usedRows
        .filter((r) => r.productId === id && r.notes?.includes(BY_HAND) === byHand)
        .filter((r) => salesOf(r.reference).some((s) => s.notes === r.notes))
        .map((r) => ({
          at: r.createdAt,
          pieces: -Number(r.quantity),
          left: leftAt(salesOf(r.reference, r.createdAt)) ?? new Date(0),
        }));
    const left = leftAt(salesOf(orderReference), pieces) ?? order?.createdAt ?? new Date(0);
    const since = (list: TypedCount[], byHand: boolean) =>
      round3(unusedFound(list, used(byHand)).reduce((n, f) => n + (f.at > left ? f.pieces : 0), 0));
    out.set(id, { found: since(counts, false), added: since(adds, true) });
  }
  return out;
}
