import { BadRequestException } from "@nestjs/common";
import { isPlainLine, packSoldIn, type SoldPackLine } from "../common/line-pack-factors";
import { soldPacksByOrderLine } from "./pack-at-sale";

/**
 * B652 / SA-178: billing a PARTIAL unit is legitimate (44 of a 96-piece, 12-per-Case line bills as
 * 3 Cases + 8 pcs, label kept, money prorated), so nothing here refuses a partial Case. Two rules:
 *
 *  1. `billPackOf`: a unit line's OWN `unitsPerBox` always wins for the split and the guard. A prior
 *     draft's pack applies only to a line with no unitLabel (a Pallet -> Case edit left the draft on
 *     the Pallet factor while the line said 12, which threw on every reconcile).
 *  2. `assertIntegerPieces`: once a line has a pack factor > 1, its quantity is a whole number of
 *     pieces (`boxes`/`pieces` are integer columns). A fractional qty (47.9995) is refused with a 400
 *     before any write: no tolerance, no snapping. A non-boxed Decimal qty (1.5 kg) is untouched, as
 *     is a quantity that is not positive (0, negative, NaN), which the callers already drop.
 */
export function billPackOf(
  li: SoldPackLine,
  priorPack?: number | null,
  livePack?: unknown,
  /** W-3345: the order's lines, for the pack the line was sold in. */
  lines: readonly SoldPackLine[] = [li],
): number {
  if ((li.unitLabel ?? "").trim() !== "") return Number(li.unitsPerBox ?? 0);
  const own = Number(li.unitsPerBox);
  if (li.boxes != null && Number(li.packAtSale) > 1 && own > 1) return own; // W-3345: the box the order page sent
  return Number(priorPack ?? li.unitsPerBox ?? packSoldIn(li, lines) ?? livePack ?? 0);
}

/** W-3345: a plain bill line at another size than its order line was sold in: the order must follow in the same transaction. */
export async function holdsAnotherSize(db: any, items: any[]): Promise<boolean> {
  const plain = items.filter((i) => isPlainLine(i) && Number(i.unitsPerBox) > 1);
  const sold = await soldPacksByOrderLine(db, plain);
  return plain.some(
    (i) => ![undefined, 1, Number(i.unitsPerBox)].includes(sold.get(i.orderItemId)),
  );
}

export function assertIntegerPieces(
  li: {
    boxes?: unknown;
    unitLabel?: string | null;
    name?: string | null;
    product?: { name?: string | null } | null;
  },
  billQty: number,
  pack: number,
): void {
  // Only a line stored WITH a box split carries a piece axis. A box-unaware line (boxes null: the
  // mobile cart, operator add-line) is a count of selling units, so 1.5 boxes is legitimate and is
  // billed as before; borrowing a pack from a prior draft or the live product here would throw it.
  if (li.boxes == null || !(pack > 1) || !(billQty > 0) || Number.isInteger(billQty)) return;
  const unit = (li.unitLabel ?? "").trim() || "box";
  throw new BadRequestException(
    `Requested qty ${billQty} of ${li.product?.name ?? li.name ?? "this line"} is not a whole number of pieces (1 ${unit} = ${pack} pieces).`,
  );
}
