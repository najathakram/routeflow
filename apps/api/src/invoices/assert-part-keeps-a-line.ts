/**
 * W-2646: an order edit may not leave one draft of a split or part-billed order with none of its products. No rebuild
 * reaches an emptied draft, so it would go on billing goods taken off the order. Read the parts BEFORE the edit's
 * line writes, assert AFTER them, both in the edit's transaction. A part already empty before the edit never refuses.
 */
import { ConflictException } from "@nestjs/common";
import { InvoiceStatus, UserRole } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { shouldSkipInPlaceResync } from "../orders/merge-idempotency";
import { splitAfterEdit } from "./invoice-order-match";
import { handSplitDrafts, readOnlySplitDeps, splitDraftPairs } from "./split-draft-reconcile";

interface Line {
  id: string;
  productId: string | null;
  name: string | null;
  status: string;
  qty: unknown;
  invoicedQty?: unknown;
}

export interface PartLines {
  /** Each live invoice's live order lines, as linked before the edit: the same save may turn a sent one into a draft. */
  parts: Array<{ id: string; invoiceNumber: string; billed: Line[] }>;
  /** Every order line id before the edit: an id outside this set is one the edit created. */
  held: Set<string>;
  /** Something was billed short before the edit. */
  short: boolean;
}

const linesOf = (tx: any, orderId: string): Promise<Line[]> =>
  tx.orderItem.findMany({
    where: { orderId },
    select: { id: true, productId: true, name: true, status: true, qty: true, invoicedQty: true },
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
        select: { id: true, invoiceNumber: true, items: { select: { orderItemId: true } } },
      },
    },
  });
  const invoices: any[] = order?.invoices ?? [];
  if (invoices.length < 2) return null; // the order's only invoice: not a part
  const lines = await linesOf(tx, orderId);
  const parts = invoices
    .map((i) => {
      const linked = new Set((i.items ?? []).map((r: any) => r.orderItemId));
      return {
        id: i.id,
        invoiceNumber: i.invoiceNumber,
        billed: lines.filter((l) => isLive(l) && linked.has(l.id)),
      };
    })
    .filter((p) => p.billed.length > 0);
  const short = shouldSkipInPlaceResync(lines.filter(isLive));
  return { parts, held: new Set(lines.map((l) => l.id)), short };
}

export async function assertPartKeepsALine(
  tx: any,
  orderId: string,
  before: PartLines | null | undefined,
  role: string | undefined,
  invoiceLed = false,
): Promise<void> {
  if (!before?.parts.length) return;
  const now = await linesOf(tx, orderId);
  const byId = new Map(now.map((l) => [l.id, l]));
  const created = now.filter((l) => isLive(l) && !before.held.has(l.id));
  // A full-list save re-creates a kept line under a new id: the same product (a custom line: the same name) is it.
  const stays = (was: Line) => {
    const same = byId.get(was.id);
    if (same) return isLive(same) && same.productId === was.productId; // a swap is a removal
    return created.some(
      (l) => l.productId === was.productId && (!!was.productId || l.name === was.name),
    );
  };
  const gone = before.parts.filter((p) => !p.billed.some(stays));
  if (!gone.length) return;
  // Judged on the invoice as it stands NOW: one that stays sent keeps the door's own answer.
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { invoices: { where: { status: InvoiceStatus.DRAFT }, select: { id: true } } },
  });
  const drafts = new Set((order?.invoices ?? []).map((i: any) => i.id));
  const emptied = gone.find((p) => drafts.has(p.id));
  if (!emptied) return;
  // The split's own rebuild (after the commit) refills every draft, e.g. a product swapped inside its category.
  const plan = await splitDraftPairs(readOnlySplitDeps, orderId, tx);
  if (plan?.pairs.every((p) => p.lines.some((l) => Number(l.qty) > 0))) return;
  // W-2667: split by hand, the emptied draft follows to 0.00
  if (await handSplitDrafts(tx, orderId, invoiceLed || !before.short)) return;
  // W-2938: split after an edit that kept a count: saved, the invoices stay as they are
  if (invoiceLed && (await splitAfterEdit(tx, orderId))) return;

  const askOffice = role === UserRole.CUSTOMER || role === UserRole.DRIVER;
  const products = emptied.billed.length;
  const only = products > 1 ? "These are the only products" : "This is the only product";
  throw new ConflictException({
    code: API_ERROR_CODES.ORDER_EDIT_EMPTIES_ONE_INVOICE,
    message: askOffice
      ? "This product is on its own invoice. Ask the office to remove it."
      : `${only} on invoice ${emptied.invoiceNumber}. Void that invoice, then make this change on the order.`,
    ...(askOffice ? { reason: "ASK_OFFICE" } : { invoiceNumber: emptied.invoiceNumber, products }),
  });
}
