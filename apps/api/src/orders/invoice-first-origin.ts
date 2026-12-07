import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";

/** The order's create-time options this file reads (CreateOrderOptions / SaleOptions carry the same flag). */
type MarkerOptions = { invoiceFirstDraft?: boolean };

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
    },
  });
}
