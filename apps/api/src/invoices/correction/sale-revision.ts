import { InternalServerErrorException } from "@nestjs/common";
import { MovementType } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { orderStockReference } from "../../orders/order-stock";
import { assertSalesNotLockedForEdit } from "../../regulated/filing-lock";
import {
  correctIssuedMatters,
  invoiceEditDecision,
  readCorrectIssued,
} from "../invoice-edit-policy";
import { assertInvoiceCurrent, invoiceEditRefusal } from "../locked-invoice-edit";
import { CONFIRMED_STATUS } from "../payment-predicates";

/**
 * IF-1S PR 3: what a sale correction sent through PATCH /invoices/:id carries into the order edit. Never a transaction:
 * the translator holds no lock and opens none (order-lock-callers.guard.spec.ts).
 */
export interface SaleRevisionInput {
  /** The invoice the admin edited (the sale's one live invoice). */
  invoiceId: string;
  /** The invoice's `updatedAt` as the editor loaded it. */
  expectedUpdatedAt: string;
  /** Optional; kept on the `invoice.revised` row. */
  reason: string | null;
}

/**
 * The sale correction's part of the invoice restatement, run by `resyncOrderInvoicesForEdit` inside the order edit's
 * transaction, under the billing lock (Order, then the order's invoices id-sorted, FOR UPDATE).
 */
export interface SaleRevision {
  /** Before the invoice is written: the editor's token must still be the invoice's, else 409 INVOICE_STALE. */
  assertCurrent(db: any): Promise<void>;
  /**
   * B1593 (R3): before `invoiceId`'s rows are rewritten, in the edit transaction under the billing lock: the sale profile of
   * the edit decision on the stored status and payments with the tenant's `invoices.correctIssued`, ZERO_TOTAL on the planned
   * total, then the filed month (the invoice door's own check). A refusal rolls the whole edit back. Nothing for any other invoice.
   */
  assertEditable(
    db: any,
    invoice: { id: string; status: unknown; payments?: ReadonlyArray<{ status?: unknown }> },
    plannedTotal: number,
  ): Promise<void>;
  /** The extra meta for the `invoice.revised` row of `invoiceId` (nothing for any other invoice). */
  auditExtra(
    invoiceId: string,
    before: ReadonlyArray<Record<string, any>>,
    after: ReadonlyArray<Record<string, any>>,
  ): Record<string, unknown>;
}

type SaleRowsDb = {
  stockMovement: { groupBy(args: any): Promise<Array<{ productId: string; _sum: any }>> };
};

/**
 * Σ of the sale's SALE rows per product (`ORDER:<orderId>`). Read twice in the edit transaction, under the Order lock: once
 * before the stock settle, once at the restatement. Every writer of these rows holds the Order lock, so the difference is
 * exactly the rows this edit wrote; `applyStockMovements` and `settleStockForEdit` are not touched to learn it.
 */
export async function saleRowsByProduct(
  db: SaleRowsDb,
  orderId: string,
): Promise<Map<string, number>> {
  const rows = await db.stockMovement.groupBy({
    by: ["productId"],
    where: { reference: orderStockReference(orderId), type: MovementType.SALE },
    _sum: { quantity: true },
  });
  return new Map(rows.map((r) => [r.productId, Number(r._sum?.quantity ?? 0)]));
}

/** The stock lines this edit wrote, per product (pieces, signed as the rows are: + back on the shelf, - out). */
export function stockLinesOf(
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
): Array<{ productId: string; pieces: number }> {
  const out: Array<{ productId: string; pieces: number }> = [];
  for (const productId of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const pieces =
      Math.round(((after.get(productId) ?? 0) - (before.get(productId) ?? 0)) * 1000) / 1000;
    if (pieces !== 0) out.push({ productId, pieces });
  }
  return out;
}

const lineView = (l: Record<string, any>) => ({
  orderItemId: l.orderItemId ?? null,
  productId: l.productId ?? null,
  qty: Number(l.qty ?? 0),
  unitPrice: roundMoney(Number(l.unitPrice ?? 0)),
  subtotal: roundMoney(Number(l.subtotal ?? 0)),
});

export function saleRevisionOf(
  input: SaleRevisionInput,
  stock: Array<{ productId: string; pieces: number }>,
  tenantId?: string | null,
): SaleRevision {
  return {
    async assertCurrent(db) {
      const invoice = await db.invoice.findUnique({
        where: { id: input.invoiceId },
        select: { id: true, updatedAt: true },
      });
      assertInvoiceCurrent(invoice ?? {}, input.expectedUpdatedAt);
    },
    async assertEditable(db, invoice, plannedTotal) {
      if (invoice.id !== input.invoiceId) return;
      if (!tenantId)
        throw new InternalServerErrorException({
          code: API_ERROR_CODES.TENANT_CONTEXT_REQUIRED,
          message: "A sale edit was judged without a business. This is a RouteFlow bug.",
        });
      const live = (invoice.payments ?? []).filter((p) => p.status !== "VOID");
      const payments = {
        live: live.length,
        confirmed: live.filter((p) => p.status === CONFIRMED_STATUS).length,
      };
      const status = String(invoice.status);
      const d = invoiceEditDecision(
        {
          admin: true, // the translator refused a non-admin before the engine
          status,
          saleEdit: true,
          payments,
          correctIssued:
            correctIssuedMatters(status, { payments }) && (await readCorrectIssued(db, tenantId)),
        },
        { money: true, newTotal: plannedTotal },
      );
      if (d.blocked) throw invoiceEditRefusal(d.blocked);
      await assertSalesNotLockedForEdit(db, { tenantId, invoiceId: invoice.id });
    },
    auditExtra(invoiceId, before, after) {
      if (invoiceId !== input.invoiceId) return {};
      return {
        source: "sale-edit",
        reason: input.reason,
        before: { lines: before.map(lineView) },
        after: { lines: after.map(lineView) },
        stock,
      };
    },
  };
}

/** IF-1S PR 3: the sale editor InvoicesService calls for an admin's issued line edit (`null`: not a sale correction). */
export interface SaleEditPort {
  edit(inv: Record<string, any>, dto: object, actor?: object): Promise<unknown>; // null: not a sale correction
}
