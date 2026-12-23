import { ConflictException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { API_ERROR_CODES } from "../common/api-error-codes";

/** The order's create-time options this file reads (CreateOrderOptions / SaleOptions carry the same flag). */
type MarkerOptions = { invoiceFirstDraft?: boolean; deliverLater?: boolean };

/**
 * IF-1S.7 7b fix 1, the marker WRITE: ONE `order.invoice-first-draft` audit row for an order that begins as an invoice-first
 * draft. It runs inside create()'s OWN transaction (orders.service.ts, the `tenantTransaction` callback that writes the order:
 * `od.recordOrderDatedAndOrigin(tx, ...)` calls it with that `tx`), so the order and its origin marker commit or roll back together;
 * a draft with no marker cannot exist. Nothing is written for any other order. The finalize reads this row and nothing else
 * to know a keyed order began as a draft (the reader ships with the finalize door).
 */
export async function recordInvoiceFirstDraft(
  tx: { auditLog: { create(args: any): Promise<unknown> } },
  user: { tenantId?: string | null; sub: string; impersonatedBy?: string | null },
  created: { id: string },
  options?: MarkerOptions,
): Promise<void> {
  if (!options?.invoiceFirstDraft) return;
  await tx.auditLog.create({
    data: {
      tenantId: user.tenantId ?? null,
      userId: user.sub,
      impersonatedBy: user.impersonatedBy ?? null,
      action: AUDIT_ACTIONS.ORDER_INVOICE_FIRST_DRAFT,
      entityType: "Order",
      entityId: created.id,
      ...(options.deliverLater ? { meta: DELIVER_LATER } : {}),
    },
  });
}

/** W-2860: on the row of a sale saved as "deliver later" (its goods left stock at the save), never on a saved draft's. */
const DELIVER_LATER = { deliverLater: true };

type MarkerDb = { auditLog: { count(args: any): Promise<number> } };

/**
 * IF-1S.7 7b fix 1, the marker READ: did this keyed order begin as an invoice-first draft? True only when create() wrote the
 * ONE `order.invoice-first-draft` row for it (recordInvoiceFirstDraft). Nothing else is inferred: not the status, not a
 * linked invoice, not the stock rows. An order that predates the marker, or any ordinary sale, answers false.
 * `savedBy` narrows it to a draft that user saved; `savedDraft` to a saved draft (W-2860: a deliver-later row carries a note).
 */
export async function beganAsInvoiceFirstDraft(
  db: MarkerDb,
  order: { id: string },
  savedBy?: string,
  savedDraft?: boolean,
): Promise<boolean> {
  const where = {
    action: AUDIT_ACTIONS.ORDER_INVOICE_FIRST_DRAFT,
    entityType: "Order",
    entityId: order.id,
    ...(savedBy ? { userId: savedBy } : {}),
    ...(savedDraft ? { meta: { equals: Prisma.DbNull } } : {}),
  };
  return (await db.auditLog.count({ where })) > 0;
}

/** W-2860: was this sale saved as "deliver later"? A saved draft, promoted or not, and every row older than this answer false. */
export async function savedToDeliverLater(
  db: { auditLog: { findMany(args: any): Promise<unknown[]> } },
  order: { id: string },
): Promise<boolean> {
  const rows = await db.auditLog.findMany({
    where: {
      action: AUDIT_ACTIONS.ORDER_INVOICE_FIRST_DRAFT,
      entityType: "Order",
      entityId: order.id,
      meta: { path: ["deliverLater"], equals: true },
    },
    select: { id: true },
    take: 1,
  });
  return rows.length > 0;
}

/** 409: the Idempotency-Key belongs to a sale that was not saved as an invoice-first draft; nothing was written. */
export const notAnInvoiceFirstDraft = () =>
  new ConflictException({
    code: API_ERROR_CODES.COUNTER_SALE_KEY_CONFLICT,
    message: "This key belongs to a sale that was not saved as an invoice-first draft",
  });
