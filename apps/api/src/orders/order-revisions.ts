import { EDIT_REVISIONS } from "./ship-state-markers";
import {
  LINE_NAME_PRODUCT_SELECT,
  lineDisplayName,
  type LooseLineProduct,
} from "../invoices/invoice-line-name";
import type { FullDiscounts } from "./line-discounts";
import type { Prisma } from "@prisma/client";
import { JwtPayload } from "../auth/jwt-payload.interface";
import { PrismaService } from "../prisma/prisma.service";

/**
 * P5-08: append one immutable OrderRevision row capturing the order's line set + money totals
 * AFTER an edit. The snapshot COPIES stored, already-rounded values verbatim — it never re-prices
 * (no `qty*unitPrice`, no re-derived discounts). The per-order `revisionNumber` (max+1) is
 * computed inside a tenant transaction so rapid autosaves can't collide on the
 * `@@unique([orderId, revisionNumber])`.
 *
 * Extracted verbatim from `OrdersService` (SA-065 size-ratchet prefactor); the service keeps a
 * thin private delegate of the same name so its callers and the guard spec's spy are unchanged.
 */
export type AppendOrderRevisionArgs = [
  orderId: string,
  user: JwtPayload | undefined,
  totals: {
    subtotal: number;
    tax: number;
    total: number;
    shippingFee?: number;
    /** W-3647: each line discount as it was before it had to give way. */
    fullDiscounts?: FullDiscounts;
  },
  source: string,
  reason?: string | null,
];

type RevisionLine = {
  productId: string | null;
  name: string | null;
  product?: LooseLineProduct | null;
  qty: unknown;
  unitPrice: unknown;
  subtotal: unknown;
  originalPrice: unknown;
  priceType: unknown;
  boxes: unknown;
  pieces: unknown;
  unitsPerBox: unknown;
  trackedCategoryId: unknown;
  trackedSubcategoryId: unknown;
  notes: unknown;
  status: unknown;
  /** SA ruling (#3418): the line's explicit author marker; absent on a caller that did not read it. */
  authorChannel?: string | null;
};

const LIVE_LINES = {
  where: (orderId: string) => ({ orderId, status: { not: "CANCELLED" as const } }),
  include: { product: { select: LINE_NAME_PRODUCT_SELECT } },
  orderBy: { createdAt: "asc" as const },
};

function revisionSnapshot(lines: RevisionLine[], totals: AppendOrderRevisionArgs[2]) {
  return {
    // F1(i) (#3418): marks a revision written by the code that records `Order.source` (`sourceRecorded`) and each
    // line's `authorChannel`, so the author rule can tell it from older, unrecorded history on a legacy order
    // (line-author-channel.ts). No clock.
    sourceRecorded: true as const,
    subtotal: totals.subtotal,
    tax: totals.tax,
    total: totals.total,
    shippingFee: totals.shippingFee ?? 0,
    ...(totals.fullDiscounts && { fullDiscounts: totals.fullDiscounts }),
    lineItems: lines.map((li) => ({
      productId: li.productId,
      name: li.name ?? lineDisplayName(li),
      qty: Number(li.qty),
      unitPrice: Number(li.unitPrice),
      subtotal: Number(li.subtotal),
      originalPrice: li.originalPrice != null ? Number(li.originalPrice) : null,
      priceType: li.priceType,
      boxes: li.boxes,
      pieces: li.pieces,
      unitsPerBox: li.unitsPerBox,
      trackedCategoryId: li.trackedCategoryId,
      trackedSubcategoryId: li.trackedSubcategoryId,
      notes: li.notes,
      status: li.status,
      // SA ruling (#3418): the line's author marker, verbatim (null = written before the marker). The author rule
      // reads it per line; a snapshot without the field falls through to the order-level rule.
      authorChannel: li.authorChannel ?? null,
    })),
  };
}

/**
 * Row 372: the revision an editing client holds. ONE derivation, over the order's EDIT revisions (the same
 * `EDIT_REVISIONS.where` `findOne` includes: ship-state markers are not edits), so the `revisionNumber` GET
 * /orders/:id exposes and the PATCH items `expectedRevisionNumber` check always read the same number.
 */
export async function latestEditRevisionNumber(
  db: { orderRevision: { aggregate(args: any): Promise<any> } },
  orderId: string,
): Promise<number> {
  const max = await db.orderRevision.aggregate({
    where: { orderId, ...EDIT_REVISIONS.where },
    _max: { revisionNumber: true },
  });
  return max?._max?.revisionNumber ?? 0;
}

/** The insert, on a transaction client `tx`: the revision number is max+1 under that transaction. */
async function insertRevision(
  tx: Prisma.TransactionClient,
  tenantId: string | null,
  [orderId, user, , source, reason]: AppendOrderRevisionArgs,
  snapshot: ReturnType<typeof revisionSnapshot>,
): Promise<void> {
  await tx.orderRevision.create({
    data: {
      tenantId,
      orderId,
      revisionNumber:
        ((await tx.orderRevision.aggregate({ where: { orderId }, _max: { revisionNumber: true } }))
          ._max.revisionNumber ?? 0) + 1,
      editedById: user?.sub ?? null,
      editedByName: user?.username ?? null,
      editedByRole: user?.role ?? null,
      source,
      reason: reason ?? null,
      snapshot: snapshot as Prisma.InputJsonObject,
    },
  });
}

export async function appendOrderRevision(
  prisma: PrismaService,
  ...args: AppendOrderRevisionArgs
): Promise<void> {
  const tenantId = prisma.getTenantId();
  const lines = await prisma.forTenant().orderItem.findMany({
    where: LIVE_LINES.where(args[0]),
    include: LIVE_LINES.include,
    orderBy: LIVE_LINES.orderBy,
  });
  const snapshot = revisionSnapshot(lines, args[2]);
  await prisma.tenantTransaction((tx) => insertRevision(tx, tenantId, args, snapshot));
}

/**
 * The same append, INSIDE the caller's transaction `tx` (lines and revision number read on `tx`), so the
 * revision commits or rolls back with the caller's own writes. Used by the ship-state marker, which must
 * never be lost while the status change it records is kept (SA-689).
 */
export async function appendOrderRevisionInTx(
  tx: Prisma.TransactionClient,
  tenantId: string | null,
  ...args: AppendOrderRevisionArgs
): Promise<void> {
  const lines = await tx.orderItem.findMany({
    where: LIVE_LINES.where(args[0]),
    include: LIVE_LINES.include,
    orderBy: LIVE_LINES.orderBy,
  });
  await insertRevision(tx, tenantId, args, revisionSnapshot(lines, args[2]));
}

/** Row 372 MF2: sources of a revision no operator edit produced (the order's lines changed under an editor). */
export const SYSTEM_MERGE_REVISION = "SYSTEM_MERGE";
export const SYSTEM_INVOICE_SYNC_REVISION = "SYSTEM_INVOICE_SYNC";
export const SYSTEM_REOPEN_REVISION = "SYSTEM_REOPEN";

/**
 * Row 372 MF2: the ONE in-tx bump for a writer that changes an order's LINES without an operator edit, so
 * an editor holding the earlier revision goes stale. Appended after the order's totals were written, from
 * the stored totals themselves. A system revision is an EDIT revision (`EDIT_REVISIONS` only excludes
 * ship-state markers), so it moves `revisionNumber`.
 */
export async function appendStoredRevisionInTx(
  tx: Prisma.TransactionClient,
  tenantId: string | null,
  orderId: string,
  source: string,
  user?: JwtPayload, // W-2783: a note saved on its own is still an operator's edit
  reason?: string,
  fullDiscounts?: FullDiscounts,
): Promise<void> {
  const o = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { subtotal: true, tax: true, total: true, shippingFee: true },
  });
  const totals = {
    subtotal: Number(o.subtotal),
    tax: Number(o.tax),
    total: Number(o.total),
    shippingFee: Number(o.shippingFee ?? 0),
    fullDiscounts,
  };
  await appendOrderRevisionInTx(tx, tenantId, orderId, user, totals, source, reason);
}

/** A merge folded loser carts into the winner. `notes`: the private notes it carried (W-3530), staff only. */
export const appendMergeRevisionInTx = (
  tx: Prisma.TransactionClient,
  tenantId: string | null,
  winnerId: string,
  notes: string[] = [],
  fullDiscounts?: FullDiscounts,
) =>
  appendStoredRevisionInTx(
    tx,
    tenantId,
    winnerId,
    SYSTEM_MERGE_REVISION,
    undefined,
    notes.join("\n") || undefined,
    fullDiscounts,
  );

/** W-3530: the notes earlier merges left in these orders' history; read before a merge deletes the orders. */
export async function mergeNotesOf(
  tx: Prisma.TransactionClient,
  orderIds: string[],
): Promise<string[]> {
  const rows = await tx.orderRevision.findMany({
    where: { orderId: { in: orderIds }, source: SYSTEM_MERGE_REVISION, reason: { not: null } },
    orderBy: { createdAt: "asc" },
    select: { reason: true },
  });
  return rows.map((r) => r.reason as string);
}

/** A reopen put every item-CANCELLED line back live (a new sale of the whole order). */
export const appendReopenRevisionInTx = (
  tx: Prisma.TransactionClient,
  tenantId: string | null,
  orderId: string,
) => appendStoredRevisionInTx(tx, tenantId, orderId, SYSTEM_REOPEN_REVISION);

/** An invoice edit back-synced the order's lines or fee (`recomputeOrderFromInvoices`). */
export const appendInvoiceSyncRevisionInTx = (
  tx: Prisma.TransactionClient,
  tenantId: string | null,
  orderId: string,
) => appendStoredRevisionInTx(tx, tenantId, orderId, SYSTEM_INVOICE_SYNC_REVISION);

/** `GET /orders/:id`: `revisionNumber` from the EDIT revisions `findOne` already included (no extra read). */
export function attachRevisionNumber(order: {
  revisions?: ReadonlyArray<{ revisionNumber: number }> | null;
}): void {
  const latest = (order.revisions ?? []).reduce((m, r) => Math.max(m, r.revisionNumber), 0);
  Object.assign(order, { revisionNumber: latest });
}
