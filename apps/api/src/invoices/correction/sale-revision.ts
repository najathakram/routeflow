import { MovementType } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { orderStockReference } from "../../orders/order-stock";
import { assertInvoiceCurrent } from "../locked-invoice-edit";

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
  /** IF-1S PR 8: the other invoices of the sale's sibling group, each with the token the translator read. */
  siblings?: ReadonlyArray<{ invoiceId: string; expectedUpdatedAt: string }>;
}

/**
 * The sale correction's part of the invoice restatement, run by `resyncOrderInvoicesForEdit` inside the order edit's
 * transaction, under the billing lock (Order, then the order's invoices id-sorted, FOR UPDATE).
 */
export interface SaleRevision {
  /** Before the invoice is written: the editor's token must still be the invoice's, else 409 INVOICE_STALE. */
  assertCurrent(db: any): Promise<void>;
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
): SaleRevision {
  return {
    async assertCurrent(db) {
      const tokens = [
        { invoiceId: input.invoiceId, expectedUpdatedAt: input.expectedUpdatedAt },
        ...(input.siblings ?? []),
      ];
      for (const t of tokens) {
        // eslint-disable-next-line no-await-in-loop
        const invoice = await db.invoice.findUnique({
          where: { id: t.invoiceId },
          select: { id: true, updatedAt: true },
        });
        assertInvoiceCurrent(invoice ?? {}, t.expectedUpdatedAt);
      }
    },
    auditExtra(invoiceId, before, after) {
      if (input.siblings?.some((s) => s.invoiceId === invoiceId))
        return {
          source: "sale-edit",
          reason: input.reason,
          editedInvoiceId: input.invoiceId, // IF-1S PR 8: restated by an edit made on its sibling
          before: { lines: before.map(lineView) },
          after: { lines: after.map(lineView) },
        };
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
