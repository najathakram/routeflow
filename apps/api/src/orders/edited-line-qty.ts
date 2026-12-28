import { normalizeBoxesPieces } from "@routeflow/pricing";
import {
  loadLiveUnitsPerBoxByProduct,
  packForLineEdit,
  storedLineEditShape,
} from "./live-pack-map";

type EditTx = Parameters<typeof packForLineEdit>[0];
type HeldLine = Parameters<typeof packForLineEdit>[1] & { qty: unknown; deliveredQty?: unknown };
type EditEntry = { qty?: number | null; boxes?: number | null; pieces?: number | null };

/**
 * W-3407: `editedLineSplit`, with a plain line sold without a size kept a count: an open page's "7 boxes, 70 pieces" means 7.
 * `packedSince` = such a line has goods out (pass the delivered figure the floor reads) and the product has a size today. The
 * floor stays quiet for it: the page used to send boxes, so this cut was always saved.
 */
export async function resolveEditedLineQty(
  tx: EditTx,
  li: HeldLine,
  item: EditEntry,
  warnSplit: (upb: number) => void,
) {
  const plain = (li.boxes ?? li.pieces ?? li.unitsPerBox) == null;
  const single = plain && li.productId && Number(li.packAtSale ?? 0) === 1 ? li.productId : null;
  const isCount = single && Number(item.boxes) > 0 && !(Number(item.pieces) > 0);
  const next = await editedLineSplit(tx, li, isCount ? { qty: item.boxes } : item, warnSplit);
  const live =
    single && Number(li.deliveredQty ?? 0) > 0
      ? (await loadLiveUnitsPerBoxByProduct(tx, [single])).get(single)
      : 0;
  return { ...next, packedSince: Number(live) > 1 };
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
async function editedLineSplit(
  tx: EditTx,
  li: HeldLine,
  item: EditEntry,
  warnSplit: (upb: number) => void,
): Promise<{ qty: number; boxes: number | null; pieces: number | null; upb: number }> {
  // A zero boxes+pieces payload is "not using box entry", not "zero quantity" (see create()): a POSITIVE check keeps
  // it from silently discarding a real item.qty typed alongside it (the split branch ignores item.qty entirely).
  const editHasSplit = (item.boxes ?? 0) > 0 || (item.pieces ?? 0) > 0;
  const wasBoxSplit = li.boxes != null || li.pieces != null;
  const { pack: unitsPerBox, soldWithNoPack, stored } = await packForLineEdit(tx, li, editHasSplit);
  const upb = Number(unitsPerBox ?? 0);
  if (stored) {
    // SA-1097: a stored split line is edited at the pack it was sold in, never today's (live-pack-map.ts).
    return { ...storedLineEditShape(item, li.qty, unitsPerBox, soldWithNoPack), upb };
  }
  if (editHasSplit) {
    warnSplit(upb);
    const split = normalizeBoxesPieces({
      boxes: item.boxes,
      pieces: item.pieces,
      qty: item.qty ?? Number(li.qty),
      unitsPerBox: upb,
    });
    return { qty: split.qty, boxes: split.boxes, pieces: split.pieces, upb };
  }
  if (wasBoxSplit && upb > 1) {
    const split = normalizeBoxesPieces({ qty: item.qty ?? Number(li.qty), unitsPerBox: upb });
    return { qty: split.qty, boxes: split.boxes, pieces: split.pieces, upb };
  }
  return { qty: item.qty ?? Number(li.qty), boxes: null, pieces: null, upb };
}
