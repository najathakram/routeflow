import { InternalServerErrorException } from "@nestjs/common";
import { MovementType } from "@prisma/client";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { roundMoney } from "@routeflow/pricing";
import type { InvoiceRevisionSource, PaidCutChoice, PaidCutChoices } from "@routeflow/types";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { STOCK_MARK } from "../../inventory/stock-mark";
import { orderStockReference } from "../../orders/order-stock";
import { assertSalesNotLockedForEdit } from "../../regulated/filing-lock";
import { confirmedBalance } from "../invoice-balance-classify";
import {
  correctIssuedMatters,
  invoiceEditDecision,
  paymentCountsOf,
  readCorrectIssued,
} from "../invoice-edit-policy";
import { auditTermsChanged } from "../invoice-terms-edit";
import { assertInvoiceCurrent, invoiceEditRefusal } from "../locked-invoice-edit";
import type { TypedFigures } from "./typed-figures";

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
  /** W-2580: the invoice's own details saved with the lines (sale-header-edit.ts); null or absent: none changed. */
  header?: SaleHeader | null;
  /** W-3150: the discount and shipping typed on that invoice (typed-figures.ts); absent: neither changed. */
  typed?: TypedFigures;
  /**
   * IF-1S.4 PR 4a: the "What changes" preview. The engine runs the whole edit and the restatement, then throws
   * `SaleEditDryRun` (the transaction rolls back); only `previewSaleEdit` sets it.
   */
  dryRun?: boolean;
  /** W-2592: an undelivered order's draft (mirror-door.ts), with the order revision the page holds (a preview may hold none). */
  mirror?: { orderRevision?: number };
  /** W-3353: the person's answer about a payment past the new total, passed on to the order edit. */
  paidCut?: PaidCutChoice;
}

/** W-2580: the changed detail columns, the payment terms they leave (null: unchanged) and who saved them. */
export interface SaleHeader {
  data: Record<string, any>;
  terms: { label: string | null; dueDate: Date | null } | null;
  actor?: JwtPayload;
  /** W-3164: the new text of the invoice's stored lines, by row id. */
  wording?: { orderId: string; texts: ReadonlyMap<string, string> };
}

/** What the restated invoice and the stock rows read, in the edit transaction, just before a dry run rolls back. */
export interface SaleEditDryRunFigures {
  status: string;
  subtotal: number;
  tax: number;
  total: number;
  /** W-2591: what is still due after the save, its own money moves included. */
  balance: number;
  stock: Array<{ productId: string; pieces: number }>;
  /** W-1900: what a real save would keep as customer credit (the excess of an already-paid invoice); absent when none. */
  creditCreated?: number;
  /** W-3353: the same with the order's other invoices; absent when those make none. */
  creditInAll?: number;
  /** W-3353: what the person can choose for that excess; absent when none. */
  choices?: PaidCutChoices;
  /** W-2591: applied credit that goes back, own credit a raise uses, and what a picked memo pays of what is due; absent when none. */
  creditReturned?: number;
  creditUsed?: number;
  memoUsed?: number;
  /** W-2592: the save puts the CONFIRMED order back to PENDING; absent when it doesn't. */
  orderBackToPending?: boolean;
}

/** The restated invoice's own figures, read in the edit transaction after its money moved. */
export async function dryRunMoneyOf(
  db: any,
  invoiceId: string,
): Promise<Pick<SaleEditDryRunFigures, "status" | "subtotal" | "tax" | "total" | "balance">> {
  const inv = await db.invoice.findUnique({
    where: { id: invoiceId },
    select: {
      status: true,
      subtotal: true,
      taxAmount: true,
      total: true,
      payments: { select: { amount: true, status: true } },
    },
  });
  const total = roundMoney(Number(inv?.total ?? 0));
  return {
    status: String(inv?.status ?? ""),
    subtotal: roundMoney(Number(inv?.subtotal ?? 0)),
    tax: roundMoney(Number(inv?.taxAmount ?? 0)),
    total,
    balance: confirmedBalance(total, inv?.payments),
  };
}

/** The dry run's answer travels as this error, thrown inside the edit transaction so it rolls back (like `EditDryRun`). */
export class SaleEditDryRun extends Error {
  constructor(readonly figures: SaleEditDryRunFigures) {
    super("sale edit dry run");
  }
}

/**
 * The sale correction's part of the invoice restatement, run by `resyncOrderInvoicesForEdit` inside the order edit's
 * transaction, under the billing lock (Order, then the order's invoices id-sorted, FOR UPDATE).
 */
export interface SaleRevision {
  typed?: TypedFigures;
  /** Before the invoice is written: the editor's token must still be the invoice's, else 409 INVOICE_STALE. */
  assertCurrent(db: any): Promise<void>;
  /**
   * B1593 (R3): before `invoiceId`'s rows are rewritten, in the edit transaction under the billing lock: the sale profile of
   * the edit decision on the stored status and payments with the tenant's `invoices.correctIssued`, ZERO_TOTAL on the planned
   * total, then the filed month (the invoice door's own check). A refusal rolls the whole edit back. Nothing for any other invoice.
   * W-2580: once allowed, a change of payment terms in this save writes its audit row here, in the same transaction.
   */
  assertEditable(
    db: any,
    invoice: { id: string; status: unknown; payments?: ReadonlyArray<{ status?: unknown }> },
    plannedTotal: number,
  ): Promise<void>;
  /** W-2580: the detail columns to write with `invoiceId`'s restatement (undefined for any other invoice, a sibling too). */
  headerOf(invoiceId: string): Record<string, any> | undefined;
  /**
   * The extra meta for the `invoice.revised` row of `invoiceId` (undefined for any other invoice). The row's before and
   * after are `writeRevised`'s full revision figures (IF-2b), so the extra carries none.
   */
  auditExtra(invoiceId: string): SaleRevisionAuditExtra | undefined;
}

/** B1611: what a sale edit adds to its `invoice.revised` row; the source is a shared `InvoiceRevisionSource`. */
export type SaleRevisionAuditExtra = {
  source: Extract<InvoiceRevisionSource, "sale-edit">;
  reason: string | null;
} & (
  | { stock: Array<{ productId: string; pieces: number }> }
  | { editedInvoiceId: string } // IF-1S PR 8: a sibling of the edited invoice; its stock rides on the edited one
);

type SaleRowsDb = {
  stockMovement: { groupBy(args: any): Promise<Array<{ productId: string; _sum: any }>> };
};

/**
 * Σ of the sale's stock rows per product (`ORDER:<orderId>`): its SALE rows, and its marked ADJUSTMENT rows, so a pair that
 * cancels out says 0 (W-3429). Read twice in the edit transaction, under the Order lock: once
 * before the stock settle, once at the restatement. Every writer of these rows holds the Order lock, so the difference is
 * exactly the rows this edit wrote; `applyStockMovements` and `settleStockForEdit` are not touched to learn it.
 */
export async function saleRowsByProduct(
  db: SaleRowsDb,
  orderId: string,
): Promise<Map<string, number>> {
  const rows = await db.stockMovement.groupBy({
    by: ["productId"],
    where: {
      reference: orderStockReference(orderId),
      OR: [
        { type: MovementType.SALE },
        { type: MovementType.ADJUSTMENT, notes: { startsWith: STOCK_MARK } },
      ],
    },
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

export function saleRevisionOf(
  input: SaleRevisionInput,
  stock: Array<{ productId: string; pieces: number }>,
  tenantId?: string | null,
): SaleRevision {
  return {
    typed: input.typed,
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
    async assertEditable(db, invoice, plannedTotal) {
      if (invoice.id !== input.invoiceId) return;
      if (!tenantId)
        throw new InternalServerErrorException({
          code: API_ERROR_CODES.TENANT_CONTEXT_REQUIRED,
          message: "A sale edit was judged without a business. This is a RouteFlow bug.",
        });
      const payments = paymentCountsOf(invoice.payments ?? []);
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
      const { terms = null, actor, wording } = input.header ?? {};
      await auditTermsChanged(db, tenantId, invoice, terms, actor); // its status is on the `invoice.revised` row
      // W-3164: the rebuild reads the rows right after this, and keeps a sent line's text (`keepSentWording`)
      for (const [id, description] of wording?.texts ?? [])
        await db.invoiceItem.update({ where: { id }, data: { description } });
    },
    headerOf: (invoiceId) => (invoiceId === input.invoiceId ? input.header?.data : undefined),
    auditExtra(invoiceId) {
      // IF-1S PR 8: a sibling restated by an edit made on another invoice of the same sale names that invoice.
      if (input.siblings?.some((s) => s.invoiceId === invoiceId))
        return { source: "sale-edit", reason: input.reason, editedInvoiceId: input.invoiceId };
      if (invoiceId !== input.invoiceId) return undefined;
      return { source: "sale-edit", reason: input.reason, stock };
    },
  };
}

/** IF-1S PR 3: the sale editor InvoicesService calls for an admin's issued line edit (`null`: not a sale correction). */
export interface SaleEditPort {
  edit(inv: Record<string, any>, dto: object, actor?: object): Promise<unknown>; // null: not a sale correction
  /** IF-1S.4 PR 4a: the read-only answer for the same body (`null`: not a sale correction). */
  preview(
    inv: Record<string, any>,
    dto: object,
    actor?: object,
  ): Promise<import("./invoice-line-to-order-edit").SalePreview | null>;
}

/** W-2860: void-sale.ts's InvoiceSaleVoider, attached to InvoicesService as the sale editor is. */
export interface UnissuedSaleVoider {
  /** `null`: not a sale of this kind, void it as ever; `plainVoid` is that void, run in the sale's own turn. */
  voidUnissued(
    inv: { id: string; orderId?: string | null },
    reason: string | undefined,
    user: object,
    plainVoid: () => Promise<any>,
  ): Promise<any>;
}
