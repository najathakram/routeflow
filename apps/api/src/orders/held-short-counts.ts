import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { editCopyFor } from "../invoices/invoice-order-match";
import { sameAxis } from "../invoices/kept-invoice-lines";
import { heldShortCounts, type HeldCounts } from "./merge-idempotency";

/** A line of the order as it stood before the edit wrote (`HELD_LINE_SELECT`). */
export interface LineBeforeEdit {
  id: string;
  productId?: string | null;
  status?: unknown;
  qty?: unknown;
  invoicedQty?: unknown;
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: unknown;
}

/**
 * W-2846: `heldShortCounts` by the ids the lines have AFTER the edit wrote them. A full-list save re-creates the lines, so a
 * held count follows its product when one line held it and one line has it now (the edit's own pairing gate,
 * `buildExistingLineMaps`). Where that can't say, or the line now counts in another unit (`sameAxis`, never converted), the
 * save is refused in the words a partly billed order already gets: never the full count.
 */
export async function heldCountsAfter(
  tx: Pick<Prisma.TransactionClient, "orderItem">,
  orderId: string,
  before: ReadonlyArray<LineBeforeEdit>,
  recreated: boolean,
  role: string | undefined,
): Promise<HeldCounts | undefined> {
  const held = heldShortCounts(before);
  if (!held) return undefined;
  const refused = () =>
    new ConflictException({
      code: API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW,
      message: editCopyFor(role),
    });
  const now = await tx.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    select: {
      id: true,
      productId: true,
      qty: true,
      boxes: true,
      pieces: true,
      unitsPerBox: true,
      product: { select: { unitsPerBox: true } },
    },
  });
  const live = before.filter((l) => l.status !== "CANCELLED");
  const after = new Map<string, number>();
  for (const own of live) {
    const count = held.get(own.id);
    if (count === undefined) continue;
    let line = now.find((l) => l.id === own.id);
    if (!line && recreated) {
      const same = now.filter(
        (l) => l.productId === own.productId && !live.some((b) => b.id === l.id),
      );
      const alone = live.filter((l) => l.productId === own.productId).length === 1;
      if (same.length > 1 || (same.length === 1 && !(own.productId && alone))) throw refused();
      line = same[0];
    }
    if (!line) continue; // taken off
    if (count > 0 && !sameAxis({ ...own, product: line.product }, line)) throw refused();
    after.set(line.id, count);
  }
  return after;
}
