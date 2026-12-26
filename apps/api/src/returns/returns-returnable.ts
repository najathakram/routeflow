/**
 * B1531b PR 1a (decision 2026-12-01, O4-S): what may still come back of each product the order has NO live line for (dropped
 * from the draft: the recompute cancelled its lines). Counted in PIECES from the order's SALE rows, never from a line's qty or
 * the live `Product.unitsPerBox`: booked out, less prior returns, less the pieces any creditable invoice charges for it (C1:
 * `chargedByProductOf`, whatever line its item names). `create()` caps with `droppedReturnable` and the office read
 * (`returnableProducts`, `GET /returns/returnable`) lists the same figures, so the screen and the server cannot disagree.
 * Until the return line stores its unit (PR 1b), only a product whose pieces equal its line unit (factor 1) is returnable.
 */
import { CREDIT_SOURCE_EXCLUDED } from "../invoices/invoice-status-sets";
import { piecesPerQtyOf } from "../credit-notes/line-credit-headroom";
import {
  PACK_LINE_SELECT,
  bookedOutByProduct,
  returnedPiecesByProduct,
  shelfGapByProduct,
  standardPackBases,
  type PriorReturned,
  type ShelfGap,
} from "./returns-pieces.util";
import { noLiveLineProducts } from "./returns-restock-pieces";
import type { ReturnableProduct, ReturnableUnresolvedReason } from "@routeflow/types";

/** The invoice-item columns `piecesPerQtyOf` reads, for every reader of the charged figure. */
export const CHARGE_ITEM_SELECT = {
  orderItemId: true,
  productId: true,
  qty: true,
  boxes: true,
  pieces: true,
  unitsPerBox: true,
  product: { select: { unitsPerBox: true } },
} as const;

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * C1: what the order's creditable invoices CHARGE per product, every item whatever its `orderItemId` (none, a live line, a
 * cancelled line, a line that is gone): `qty x piecesPerQtyOf`, divided by `factorOf` when the caller counts in line units.
 * DRAFT counts; only `CREDIT_SOURCE_EXCLUDED` (VOID, WRITTEN_OFF) is left out.
 */
export function chargedByProductOf(
  invoices:
    ReadonlyArray<{ status?: unknown; items?: ReadonlyArray<any> | null }> | null | undefined,
  factorOf: (productId: string) => number = () => 1,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const inv of invoices ?? []) {
    if (CREDIT_SOURCE_EXCLUDED.includes(inv.status as any)) continue;
    for (const it of inv.items ?? []) {
      const units = (Number(it.qty ?? 0) * piecesPerQtyOf(it)) / factorOf(it.productId);
      if (it.productId && units > 0) out.set(it.productId, (out.get(it.productId) ?? 0) + units);
    }
  }
  return out;
}

export interface DroppedFigure {
  productId: string;
  /** pieces that may still come back; 0 when `unresolvedReason` is set */
  returnablePieces: number;
  /** pieces charged on a creditable invoice (not returnable here: a credit note) */
  charged: number;
  unresolvedReason: ReturnableUnresolvedReason | null;
}

/** The one returnable figure per product with no live line, from figures the caller read under its lock. Pure. */
export function droppedReturnable(
  lines: ReadonlyArray<{ productId: string | null; status?: string | null }>,
  bookedOut: ReadonlyMap<string, number>,
  shelf: ReadonlyMap<string, ShelfGap>,
  prior: Readonly<Record<string, PriorReturned>>,
  charged: ReadonlyMap<string, number>,
): Map<string, DroppedFigure> {
  const out = new Map<string, DroppedFigure>();
  for (const productId of noLiveLineProducts(lines)) {
    const c = charged.get(productId) ?? 0;
    const gap = shelf.get(productId);
    const p = prior[productId];
    const unresolvedReason: ReturnableUnresolvedReason | null = !bookedOut.has(productId)
      ? "NO_STOCK_RECORD"
      : !gap || "unresolved" in gap || gap.factor !== 1 || (p && "unknown" in p)
        ? "UNIT_NOT_STORED"
        : null;
    const returnablePieces =
      unresolvedReason || !gap || !("pieces" in gap)
        ? 0
        : Math.max(0, r3(gap.pieces - (p && "pieces" in p ? p.pieces : 0) - c));
    out.set(productId, { productId, returnablePieces, charged: c, unresolvedReason });
  }
  return out;
}

/** The product's name for a message the office reads: the catalog name, else the line's own; never an id. */
export const productNameOf = (
  line: { name?: string | null; product?: { name?: string | null } | null } | undefined,
): string => line?.product?.name || line?.name || "This product";

/**
 * `GET /returns/returnable?orderId=`: one row per product with no live line. `tx` is the caller's tenant transaction
 * (`forTenant()`), so an order of another tenant reads as none and lists nothing.
 */
export async function returnableProducts(tx: any, orderId: string): Promise<ReturnableProduct[]> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      lineItems: {
        select: {
          ...PACK_LINE_SELECT,
          name: true,
          product: { select: { unitsPerBox: true, name: true } },
        },
      },
      invoices: { select: { status: true, items: { select: CHARGE_ITEM_SELECT } } },
    },
  });
  if (!order || noLiveLineProducts(order.lineItems).size === 0) return [];
  const lines: any[] = order.lineItems;
  const bases = await standardPackBases(tx, orderId, lines);
  const [bookedOut, prior] = await Promise.all([
    bookedOutByProduct(tx, orderId),
    returnedPiecesByProduct(tx, orderId, bases),
  ]);
  const figures = droppedReturnable(
    lines,
    bookedOut,
    shelfGapByProduct(lines, bookedOut, bases),
    prior,
    chargedByProductOf(order.invoices),
  );
  return [...figures.values()].map((f) => {
    const line = lines
      .filter((l) => l.productId === f.productId)
      .sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity))[0];
    return {
      productId: f.productId,
      name: productNameOf(line),
      returnablePieces: f.returnablePieces,
      packSnapshot: {
        unitsPerBox: line?.unitsPerBox != null ? Number(line.unitsPerBox) : null,
        unitLabel: line?.unitLabel ?? null,
      },
      unresolvedReason: f.unresolvedReason,
    };
  });
}
