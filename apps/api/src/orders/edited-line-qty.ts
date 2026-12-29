import { normalizeBoxesPieces } from "@routeflow/pricing";
import { isPlainLine } from "../products/pack-intro-undo";
import { heldAtBookedFloor } from "./delivered-stamp";
import {
  loadLiveUnitsPerBoxByProduct,
  packForLineEdit,
  storedLineEditShape,
} from "./live-pack-map";
import { sizedAsTaken } from "./order-stock";

type SplitEntry = { id?: string; orderItemId?: string; boxes?: number; pieces?: number };

/**
 * W-3357: the lines whose typed boxes are a count. The order page shows an old plain line's 10 as 10 boxes, so "7" arrives
 * as `{ qty: 84, boxes: 7, pieces: 0 }`: 7 of what the line was sold in. Not when today's size is that size (the split is
 * right), and not when the order's rows don't prove the line's size.
 */
export async function linesTypedAsCounts(
  db: any,
  orderId: string,
  held: readonly any[],
  items: readonly SplitEntry[] | undefined,
): Promise<ReadonlySet<string>> {
  const typed = new Set(
    (items ?? [])
      .filter((e) => Number(e.boxes) > 0 && !(Number(e.pieces) > 0))
      .map((e) => e.id ?? e.orderItemId),
  );
  if (!held.some((h) => typed.has(h.id) && isPlainLine(h))) return new Set();
  const booked = await heldAtBookedFloor(db, orderId, [...held]);
  const { held: sized } = await sizedAsTaken(db, orderId, booked, []);
  const old = sized.filter((l, n) => l !== booked[n] && typed.has(l.id));
  const packs = await loadLiveUnitsPerBoxByProduct(
    db,
    old.map((l) => l.productId),
  );
  const splitAt = new Map(booked.map((l) => [l.id, l.unitsPerBox ?? packs.get(l.productId)]));
  return new Set(
    old.filter((l) => Number(l.unitsPerBox) !== Number(splitAt.get(l.id))).map((l) => l.id),
  );
}

/**
 * SA-1506 PR-1 prefactor (SA-065 class, behaviour-neutral): the per-line quantity + box/piece split resolution of
 * `updateOrderItems`' merge branch, lifted VERBATIM out of `orders.service.ts` (its file sat one line under its
 * size ratchet). The caller keeps the `qty <= 0` skip and the quantity floor, which read the result.
 *
 * Resolves qty + the box/piece split of an EXISTING catalog line, PRESERVING its denomination:
 *  - an explicit boxes/pieces edit wins;
 *  - else a box-split line re-derives its split from the new qty (box price prorated, stale boxes/pieces refreshed);
 *  - else a selling-unit / non-boxed line keeps boxes/pieces null.
 * The box size is resolved for a catalog line even on a qty-ONLY edit. A STORED split line reads the pack it was sold
 * in, never today's product pack; one that can't be read is refused (SA-1097, L-332).
 */
export async function resolveEditedLineQty(
  tx: Parameters<typeof packForLineEdit>[0],
  li: Parameters<typeof packForLineEdit>[1] & { qty: unknown },
  item: {
    qty?: number | null;
    boxes?: number | null;
    pieces?: number | null;
    /** W-3357: set by the server only (`linesTypedAsCounts`). */
    asCount?: boolean;
  },
  warnSplit: (upb: number) => void,
): Promise<{
  qty: number;
  boxes: number | null;
  pieces: number | null;
  upb: number;
  /** The held quantity the delivered floor reads. */
  was: unknown;
}> {
  // `was` 0 keeps the floor quiet: read as boxes, this cut was always saved
  if (item.asCount) return { qty: Number(item.boxes), boxes: null, pieces: null, upb: 0, was: 0 };
  const was = li.qty;
  // A zero boxes+pieces payload is "not using box entry", not "zero quantity" (see create()): a POSITIVE check keeps
  // it from silently discarding a real item.qty typed alongside it (the split branch ignores item.qty entirely).
  const editHasSplit = (item.boxes ?? 0) > 0 || (item.pieces ?? 0) > 0;
  const wasBoxSplit = li.boxes != null || li.pieces != null;
  const { pack: unitsPerBox, soldWithNoPack, stored } = await packForLineEdit(tx, li, editHasSplit);
  const upb = Number(unitsPerBox ?? 0);
  if (stored) {
    // SA-1097: a stored split line is edited at the pack it was sold in, never today's (live-pack-map.ts).
    return { ...storedLineEditShape(item, li.qty, unitsPerBox, soldWithNoPack), upb, was };
  }
  if (editHasSplit) {
    warnSplit(upb);
    const split = normalizeBoxesPieces({
      boxes: item.boxes,
      pieces: item.pieces,
      qty: item.qty ?? Number(li.qty),
      unitsPerBox: upb,
    });
    return { qty: split.qty, boxes: split.boxes, pieces: split.pieces, upb, was };
  }
  if (wasBoxSplit && upb > 1) {
    const split = normalizeBoxesPieces({ qty: item.qty ?? Number(li.qty), unitsPerBox: upb });
    return { qty: split.qty, boxes: split.boxes, pieces: split.pieces, upb, was };
  }
  return { qty: item.qty ?? Number(li.qty), boxes: null, pieces: null, upb, was };
}
