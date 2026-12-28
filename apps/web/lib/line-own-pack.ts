import { resolveStoredLinePack, unitWords } from "@routeflow/pricing";

/** The order-line fields the answer reads (a structural slice of `OrderItem`, Decimals arrive as numbers or strings). */
export interface OwnPackLine {
  productId?: string | null;
  qty: number | string;
  boxes?: number | string | null;
  pieces?: number | string | null;
  unitsPerBox?: number | string | null;
  /** W-3345: the size it was sold in; 1 = sold without one, empty = not on record. */
  packAtSale?: number | null;
  unitLabel?: string | null;
  unitPrice: number | string;
  subtotal?: number | string | null;
  promoFreeUnits?: number | string | null;
  product?: { unitsPerBox?: number | string | null } | null;
}

/**
 * SA-1097 A-2: the pack a STORED box-split line was sold in, as the server's edit reads it (the same
 * `resolveStoredLinePack`, so the preview and the payload agree with what the API will accept).
 *  - `as-stored`: not a stored split line without a snapshot (it has its own snapshot, no split, a unit label
 *    or no product), so the line's snapshot / the live product answers as before.
 *  - `pack`: the line's own pack. `none`: it was sold with no pack (priced qty x price).
 *  - `unreadable`: neither the split nor the money can say; the server refuses an edit of it.
 */
export type LineOwnPack =
  | { kind: "as-stored" }
  | { kind: "pack"; pack: number }
  | { kind: "none" }
  | { kind: "unreadable" };

export function lineOwnPack(li: OwnPackLine): LineOwnPack {
  if (!li.productId || li.unitLabel != null || (li.boxes == null && li.pieces == null))
    return { kind: "as-stored" };
  if (Number(li.unitsPerBox ?? 0) > 1) return { kind: "as-stored" };
  const livePack = li.product?.unitsPerBox == null ? undefined : Number(li.product.unitsPerBox);
  const r = resolveStoredLinePack({
    qty: Number(li.qty),
    boxes: li.boxes == null ? null : Number(li.boxes),
    pieces: li.pieces == null ? null : Number(li.pieces),
    unitsPerBox: li.unitsPerBox == null ? null : Number(li.unitsPerBox),
    unitPrice: Number(li.unitPrice),
    subtotal: Number(li.subtotal ?? 0),
    freeUnits: Number(li.promoFreeUnits ?? 0),
    livePack,
  });
  if (!r.ok) return { kind: "unreadable" };
  return r.pack === null ? { kind: "none" } : { kind: "pack", pack: r.pack };
}

const todaysPack = (li: OwnPackLine) => Number(li.product?.unitsPerBox ?? 0);
/** A listed line with only a count: no split, no size and no unit of its own. */
const isPlainLine = (li: OwnPackLine) =>
  !!li.productId && (li.boxes ?? li.pieces ?? li.unitsPerBox ?? li.unitLabel) == null;

/**
 * The pack a screen shows or splits a line at: the line's own (snapshot, then the stored-line answer, then the size a
 * plain line was sold in), never today's product pack for a stored split line. null = no pack (or none readable).
 */
export function lineDisplayPack(li: OwnPackLine): number | null {
  const own = lineOwnPack(li);
  if (own.kind === "pack") return own.pack;
  if (own.kind === "none" || own.kind === "unreadable") return null;
  // W-3407: sold without a size, or no size today: a plain count
  if (isPlainLine(li) && li.packAtSale)
    return li.packAtSale > 1 && todaysPack(li) > 1 ? li.packAtSale : null;
  const pack = li.unitsPerBox ?? li.product?.unitsPerBox ?? null;
  return pack == null ? null : Number(pack);
}

/** W-3407: the one sentence under a plain line's count when the size it was sold in isn't today's, or isn't on record. */
export function soldSizeNote(li: OwnPackLine | undefined, changed: boolean): string | null {
  if (!li || !isPlainLine(li)) return null;
  const [sold, today] = [li.packAtSale, todaysPack(li)];
  const { lower, lowerOther } = unitWords().pack;
  if (!sold)
    return changed && today > 1
      ? `Size when sold isn't on record. Counted in today's ${lower} of ${today}.`
      : null;
  if (sold === Math.max(today, 1)) return null;
  const now =
    today > 1 ? `Today's ${lower} is ${today}.` : `The product has no ${lower} size today.`;
  return sold > 1
    ? `Sold in ${lowerOther} of ${sold}. ${now}`
    : `Sold without a ${lower} size. ${now}`;
}
