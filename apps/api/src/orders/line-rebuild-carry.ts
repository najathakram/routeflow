import type { Prisma } from "@prisma/client";
import { keepSoldSizes } from "../products/billed-at-sold-size";
import {
  countsUnits,
  isPlainLine,
  ownPackAt,
  packHistoryOf,
  packSizeOf,
  type PackChange,
} from "../products/pack-history";
import { markOwnPackToday } from "./live-pack-map";
import {
  captureCompositionCarry,
  type CompositionCarry,
  type PreEditLine,
} from "./order-edit-composition";

type RebuiltLine = PreEditLine & {
  createdAt?: Date | string | null;
  unitsPerBox?: unknown;
  boxes?: unknown;
  pieces?: unknown;
  unitLabel?: string | null;
};

/** Later than every line the last pack change found, so a line dated so is read at today's pack. */
const afterLastChange = (history: readonly PackChange[]): Date =>
  new Date(Math.max(...history.map((c) => (c.linesUntil ? c.linesUntil.getTime() + 1 : +c.at))));

/**
 * What a full-list save hands from each stored line to the line that replaces it: its composition, and (W-3008) a date that
 * fits its number. A replaced line keeps the old date, which sizes a PLAIN line. But a boxed or unit line written again as
 * a plain one counts in today's pack: once the pack has changed since the old date, it is dated after that change instead.
 * W-3068: not a count of packs an invoice save wrote its own pack on (no split): it still counts in the pack its date gives.
 */
export async function captureLineCarry(
  tx: Prisma.TransactionClient,
  lines: RebuiltLine[],
  incoming: Array<{ productId?: string | null; sourceLineId?: string }>,
): Promise<CompositionCarry> {
  const composition = await captureCompositionCarry(tx, lines, incoming);
  await markOwnPackToday(tx, lines); // read by the promotion groups of a full list (split-promo-group.ts)
  await keepSoldSizes(tx, lines); // read by every credit and return count until the save is done
  const named = new Set(incoming.map((i) => i.sourceLineId));
  const sized = lines.filter(
    (l) => l.productId && l.createdAt && named.has(l.id) && !isPlainLine(l as any),
  );
  const history = await packHistoryOf(
    tx,
    sized.map((l) => l.productId as string),
  );
  const dates = new Map<string, Date>();
  for (const l of sized) {
    const changes = history.get(l.productId as string);
    const own = changes ? ownPackAt(changes, l.createdAt!) : null;
    if (own != null && !(countsUnits(l) && packSizeOf(l.unitsPerBox) === own))
      dates.set(l.id, afterLastChange(changes!));
  }
  return {
    restore: async (txn, newLineId, item) => {
      await composition.restore(txn, newLineId, item);
      const createdAt = dates.get(item.sourceLineId ?? "");
      if (createdAt)
        await txn.orderItem.updateMany({
          where: { id: newLineId, unitsPerBox: null, boxes: null, pieces: null, unitLabel: null },
          data: { createdAt },
        });
    },
  };
}
