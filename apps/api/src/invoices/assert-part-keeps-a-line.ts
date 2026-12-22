/**
 * W-2646: an order edit may not leave one draft of a split or part-billed order with none of its products. No rebuild
 * reaches an emptied draft, so it would go on billing goods taken off the order. Read the drafts BEFORE the edit's
 * line writes, assert AFTER them, both in the edit's transaction. A draft already empty before the edit never refuses.
 */
import { ConflictException } from "@nestjs/common";
import { InvoiceStatus, UserRole } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { groupOrderLinesForInvoicing } from "./invoice-line-groups";
import { splitDraftPairs } from "./split-draft-reconcile";

interface Line {
  id: string;
  productId: string | null;
  name: string | null;
  status: string;
  qty: unknown;
}

export interface PartLines {
  /** Each draft's live order lines, as linked before the edit. */
  parts: Array<{ invoiceNumber: string; billed: Line[] }>;
  /** Every order line id before the edit: an id outside this set is one the edit created. */
  held: Set<string>;
}

const linesOf = (tx: any, orderId: string): Promise<Line[]> =>
  tx.orderItem.findMany({
    where: { orderId },
    select: { id: true, productId: true, name: true, status: true, qty: true },
  });
const isLive = (l: Line) => l.status !== "CANCELLED" && Number(l.qty) > 0;

export async function readPartLines(tx: any, orderId: string): Promise<PartLines | null> {
  // Read through the order: the same rows as an invoice read, by the relation.
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: {
      invoices: {
        where: { status: { not: InvoiceStatus.VOID } },
        orderBy: { createdAt: "asc" },
        select: { invoiceNumber: true, status: true, items: { select: { orderItemId: true } } },
      },
    },
  });
  const invoices: any[] = order?.invoices ?? [];
  if (invoices.length < 2) return null; // the order's only invoice: not a part
  const lines = await linesOf(tx, orderId);
  const parts = invoices
    .filter((i) => i.status === InvoiceStatus.DRAFT)
    .map((i) => {
      const linked = new Set((i.items ?? []).map((r: any) => r.orderItemId));
      return {
        invoiceNumber: i.invoiceNumber,
        billed: lines.filter((l) => isLive(l) && linked.has(l.id)),
      };
    })
    .filter((p) => p.billed.length > 0);
  return { parts, held: new Set(lines.map((l) => l.id)) };
}

export async function assertPartKeepsALine(
  tx: any,
  orderId: string,
  before: PartLines | null | undefined,
  role: string | undefined,
): Promise<void> {
  if (!before?.parts.length) return;
  const now = await linesOf(tx, orderId);
  const byId = new Map(now.map((l) => [l.id, l]));
  const created = now.filter((l) => isLive(l) && !before.held.has(l.id));
  // A full-list save re-creates a kept line under a new id: the same product (a custom line: the same name) is it.
  const stays = (was: Line) => {
    const same = byId.get(was.id);
    if (same) return isLive(same);
    return created.some(
      (l) => l.productId === was.productId && (!!was.productId || l.name === was.name),
    );
  };
  const emptied = before.parts.find((p) => !p.billed.some(stays));
  if (!emptied) return;
  // The split's own rebuild (after the commit) refills every draft, e.g. a product swapped inside its category.
  const plan = await splitDraftPairs(
    {
      groupOrderLinesForInvoicing: (items, db) =>
        groupOrderLinesForInvoicing(items, db, () => undefined),
    },
    orderId,
    tx,
  );
  if (plan?.pairs.every((p) => p.lines.some((l) => Number(l.qty) > 0))) return;

  const askOffice = role === UserRole.CUSTOMER || role === UserRole.DRIVER;
  const [only, them] =
    emptied.billed.length > 1
      ? ["These are the only products", "them"]
      : ["This is the only product", "it"];
  throw new ConflictException({
    code: API_ERROR_CODES.ORDER_EDIT_EMPTIES_ONE_INVOICE,
    message: askOffice
      ? "This product is on its own invoice. Ask the office to remove it."
      : `${only} on invoice ${emptied.invoiceNumber}. Void that invoice, then take ${them} off on the order.`,
    ...(askOffice ? { reason: "ASK_OFFICE" } : { invoiceNumber: emptied.invoiceNumber }),
  });
}
