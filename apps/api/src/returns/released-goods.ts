/**
 * W-2853: goods a stop left undelivered are back in stock already (`OrderItem.releasedQty`, orders/stop-release.ts). A
 * return that names them is accepted, never refused: the part that is back already adds no stock and makes no credit, and the
 * answer says so. Only what is beyond it is a real return.
 *
 * Which pieces come first is read from who sends it. The driver's screen (POST /returns as a DRIVER) lists only what its own
 * stop left undelivered, so its count is those pieces first. Everyone else counts what the customer gave back, so for them
 * the already-back pieces are the last ones: only what the delivered goods can't cover.
 */
import { toPieces } from "@routeflow/pricing";
import { loadLiveUnitsPerBoxByProduct } from "../orders/live-pack-map";
import type { ResolvedLineItem } from "./return-line-items";
import {
  PACK_LINE_SELECT,
  capBasis,
  shelfPiecesOf,
  shippedQtyOf,
  soldQtyForProduct,
  type OrderLineForPieces,
  type PriorReturned,
  type ShelfGap,
} from "./returns-pieces.util";
import type { ProductPackBasis } from "./returns-restock-pieces";

const EPS = 1e-6;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** What the person reads when some of what they sent back was already in stock. */
export const ALREADY_BACK_MESSAGE = "Already back in stock.";
export interface AlreadyBack {
  productId: string;
  qty: number;
}

/**
 * How much of each payload item is already back in stock, in the line's own unit, by the item's position. Several items of one
 * product share one count. A product whose prior returns or pack can't be read sets nothing aside: `create()` answers it.
 */
export function alreadyBackByItem(args: {
  role: string | undefined;
  lines: readonly OrderLineForPieces[];
  items: ReadonlyArray<{ productId: string; qty?: unknown; unit?: unknown }>;
  resolved: ReadonlyMap<number, ResolvedLineItem>;
  packBases: Map<string, ProductPackBasis>;
  shelf: ReadonlyMap<string, ShelfGap>;
  prior: Readonly<Record<string, PriorReturned | undefined>>;
  priorByLine: ReadonlyMap<string, number>;
}): Map<number, number> {
  const out = new Map<number, number>();
  const back = args.lines.filter((l) => l.status !== "CANCELLED" && Number(l.releasedQty ?? 0) > 0);
  const leftBack = new Map(back.map((l) => [l.id as string, Number(l.releasedQty)]));
  const leftOfProduct = new Map<string, number>();
  const leftOfLine = new Map<string, number>();
  args.items.forEach((item, index) => {
    const mine = back.filter((l) => l.productId === item.productId);
    if (mine.length === 0 || item.unit != null) return;
    const r = args.resolved.get(index);
    const qty = Number(r ? r.qty : item.qty);
    if (!(qty > 0)) return;
    const from = r?.orderItemId ? mine.filter((l) => l.id === r.orderItemId) : mine;

    let want = qty;
    if (args.role !== "DRIVER") {
      const cap = capBasis(args.packBases, item.productId);
      const factor = cap.mode === "pieces" ? cap.factor : 1;
      const prior = args.prior[item.productId];
      if (prior && "unknown" in prior && cap.mode === "pieces") return;
      const shelf = shelfPiecesOf(args.shelf, item.productId) / factor;
      const returned = !prior ? 0 : "unknown" in prior ? prior.lineUnits : prior.pieces / factor;
      const product =
        leftOfProduct.get(item.productId) ??
        soldQtyForProduct({ lineItems: [...args.lines] }, item.productId) + shelf - returned;
      const line = !r?.orderItemId
        ? product
        : (leftOfLine.get(r.orderItemId) ??
          shippedQtyOf(r.line) + shelf - (args.priorByLine.get(r.orderItemId) ?? 0) / factor);
      const real = Math.min(qty, Math.max(0, Math.min(product, line)));
      leftOfProduct.set(item.productId, product - real);
      if (r?.orderItemId) leftOfLine.set(r.orderItemId, line - real);
      want = qty - real;
    }
    let aside = 0;
    for (const l of from) {
      const take = Math.min(want - aside, leftBack.get(l.id as string) ?? 0);
      if (!(take > EPS)) continue;
      leftBack.set(l.id as string, r3((leftBack.get(l.id as string) ?? 0) - take));
      aside += take;
    }
    if (aside > EPS) out.set(index, r3(aside));
  });
  return out;
}

/** The items' already-back counts, one entry per product, for the answer. */
export function alreadyBackSummary(
  items: ReadonlyArray<{ productId: string }>,
  aside: ReadonlyMap<number, number>,
): AlreadyBack[] {
  const byProduct = new Map<string, number>();
  for (const [index, qty] of aside) {
    const { productId } = items[index]!;
    byProduct.set(productId, r3((byProduct.get(productId) ?? 0) + qty));
  }
  return [...byProduct].map(([productId, qty]) => ({ productId, qty }));
}

/** The same count for the inline door, in PIECES: what these orders of this customer released of each product. */
export async function releasedPiecesByProduct(
  db: any,
  customerId: string,
  orderIds: readonly string[],
  productIds: readonly string[],
): Promise<Map<string, number>> {
  const lines: any[] =
    orderIds.length === 0
      ? []
      : ((await db.orderItem.findMany({
          where: {
            orderId: { in: [...orderIds] },
            order: { customerId },
            productId: { in: [...productIds] },
            status: { not: "CANCELLED" },
            releasedQty: { gt: 0 },
          },
          select: PACK_LINE_SELECT,
        })) ?? []);
  const out = new Map<string, number>();
  if (lines.length === 0) return out;
  const packs = await loadLiveUnitsPerBoxByProduct(db, [...productIds]);
  for (const l of lines) {
    const pieces = toPieces(l, Number(l.releasedQty), packs.get(l.productId));
    out.set(l.productId, r3((out.get(l.productId) ?? 0) + pieces));
  }
  return out;
}
