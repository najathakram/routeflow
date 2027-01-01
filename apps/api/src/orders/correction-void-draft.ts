import { ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { auditActorOf } from "../audit/request-actor";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { lockSourcedCreditNotes } from "../credit-notes/credit-note-locks";
import {
  saleRowsByProduct,
  stockLinesOf,
  type SaleEditDryRunFigures,
  type SaleRevisionInput,
} from "../invoices/correction/sale-revision";
import type { InvoicesService } from "../invoices/invoices.service";
import { assertNoCashRefundOnInvoice } from "../invoices/invoice-cash-refund-guard";
import { lockInvoiceRow } from "../invoices/invoice-send-guard";
import { sourcedLiveNotesWhere } from "../invoices/invoice-void-tx";
import { UNPROJECTED_CUTTING_MESSAGE, fill } from "./delivered-line-copy";
import type { syncInvoicesAfterEdit } from "./order-edit-invoice-sync";

/**
 * W-1726 PR1b: the void of an unsent draft and the cut of the line it shares with a paid invoice, in ONE edit transaction.
 * The order-corrections runner passes `correction` as the fourth argument of `updateOrderItems` (never a request body, never
 * a controller or a translator). With `voidDraftId` the draft is voided in `lockFirst`, under the locks, before the edit
 * reads the order; every `restateInvoices` exit then ends in `endCorrection`: an edit that restated no invoice is a 409 (the
 * void rolls back with it), and `dryRun` reads the figures on the transaction and throws `CorrectionDryRun`, which rolls it
 * all back. Nothing is sent. A refusal is 409 ORDER_INVOICES_NEED_REVIEW plus a `why`.
 */
export interface CorrectionInput {
  voidDraftId?: string;
  reason: string;
  dryRun?: boolean;
  /**
   * Read on the edit transaction, pinned, after the restate: a dry run keeps its answer, a real run commits only if it
   * does not throw.
   */
  read?: (tx: any) => Promise<unknown>;
}

/** W-3683: the transaction's one attempt gives up after `timeout` ms and ends at `stop`. */
export interface EditAsk {
  timeout: number;
  /** W-3803: the page has a return typed too; the new prices count as they will in that save. */
  besideReturn?: true;
  /** In the edit's transaction, where it would commit. Always throws. */
  stop(tx: any, routing: Parameters<typeof syncInvoicesAfterEdit>[2]): Promise<never>;
}

/** The runner-only fields of the fourth `updateOrderItems` argument. */
export interface CorrectionEditOpts {
  sale?: SaleRevisionInput;
  correction?: CorrectionInput;
  /** W-3578, W-3487: ONLY the staff Merge. The day, notes and mark it changes, saved together with the goods. */
  header?: { requestedDeliveryDate?: Date; notes?: string | null; urgent?: boolean };
  /** W-3683: ONLY `askEditTotal`, never a body field: answer, then roll back. */
  askOnly?: EditAsk;
  /** W-3887: ONLY the order page's save and `askEditTotal`: notes alone are saved on their own, a sent invoice stays sent. */
  keepSent?: boolean;
}

export interface CorrectionDryRunFigures {
  read: unknown;
  stock: SaleEditDryRunFigures["stock"];
  line: { qty: number; deliveredQty: number; invoicedQty: number } | null;
  commissionRows: number;
  ledgerRows: number;
}

/** The dry run's answer travels as this error, thrown inside the edit transaction so it rolls back. */
export class CorrectionDryRun extends Error {
  constructor(readonly figures: CorrectionDryRunFigures) {
    super("correction dry run");
  }
}

const needsReview = (why: string) =>
  new ConflictException({
    code: API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW,
    message: fill(UNPROJECTED_CUTTING_MESSAGE),
    why,
  });

interface VoidDraftArgs {
  orderId: string;
  /** The one line the edit cuts (null when the edit names more than one). */
  lineId: string | null;
  voidDraftId: string;
  user: Parameters<typeof auditActorOf>[0];
  reason: string;
  invoices: Pick<InvoicesService, "voidInvoiceInTx">;
}

/** Called by `lockFirst` right after the returns lock: judge the draft under its own locks, then void it. */
export async function voidDraftInTx(tx: any, a: VoidDraftArgs): Promise<void> {
  const id = a.voidDraftId;
  const head = await tx.invoice.findUnique({ where: { id }, select: { orderId: true } });
  if (head?.orderId !== a.orderId) throw needsReview("the draft is not an invoice of this order");
  const inv = await lockInvoiceRow(tx, id, a.orderId); // Order, then Invoice (SA-214)
  await lockSourcedCreditNotes(tx, id);
  const order = await tx.order.findUnique({
    where: { id: a.orderId },
    select: { counterSale: true, fulfillPath: true },
  });
  const others = await tx.invoice.count({
    where: { orderId: a.orderId, status: { not: InvoiceStatus.VOID }, id: { not: id } },
  });
  const links: Array<{ orderItemId: string | null }> = await tx.invoiceItem.findMany({
    where: { invoiceId: id },
    select: { orderItemId: true },
  });
  const n = {
    mails: await tx.emailDelivery.count({ where: { entityType: "Invoice", entityId: id } }),
    notes: await tx.creditNote.count({ where: sourcedLiveNotesWhere(id) }),
    onOrder: await tx.orderCreditNote.count({ where: { orderId: a.orderId } }),
    wallet: await tx.invoicePayment.count({
      where: {
        invoice: { orderId: a.orderId, status: { not: InvoiceStatus.VOID } },
        method: { in: ["CREDIT_NOTE", "ADVANCE"] },
      },
    }),
  };
  const refuse: Array<[boolean, string]> = [
    [inv.status !== InvoiceStatus.DRAFT, "the invoice is not a draft"],
    [!!inv.sentAt, "the invoice was sent"],
    [n.mails > 0, "an email was recorded for the invoice"],
    [(inv.payments ?? []).length > 0, "the invoice has a payment"],
    [n.notes > 0, "a credit memo was issued from the invoice"],
    [!!inv.deliveryBatchId || inv.depositPercent != null, "the invoice is in a batch or deposit"],
    [!!order?.counterSale || order?.fulfillPath === "PICKUP", "the sale is a counter sale"],
    [
      !a.lineId || links.length === 0 || links.some((l) => l.orderItemId !== a.lineId),
      "the invoice bills a line other than the one cut",
    ],
    [others !== 1, "the order must keep exactly one other live invoice"],
    [n.onOrder > 0, "a credit memo on the order"],
    [n.wallet > 0, "a credit or advance payment on a live invoice"],
  ];
  const hit = refuse.find(([yes]) => yes);
  if (hit) throw needsReview(hit[1]);
  try {
    await assertNoCashRefundOnInvoice(tx, id, a.orderId);
  } catch (e) {
    throw e instanceof ConflictException ? needsReview("a cash refund was recorded") : e;
  }
  await a.invoices.voidInvoiceInTx(tx, id, a.orderId, {
    actor: auditActorOf(a.user),
    reason: a.reason,
    door: "order-edit",
  });
}

/** Every `restateInvoices` exit: not restated is a 409 before commit; a dry run reads the figures and rolls back. */
export async function endCorrection(
  tx: any,
  c: CorrectionInput,
  orderId: string,
  lineId: string | null,
  restated: boolean,
  before: Map<string, number> | undefined,
): Promise<void> {
  if (!restated) throw needsReview("the edit restated no invoice");
  if (!c.dryRun) {
    await c.read?.(tx); // the last word before the commit: a throw rolls the whole edit back
    return;
  }
  const line = lineId
    ? await tx.orderItem.findUnique({
        where: { id: lineId },
        select: { qty: true, deliveredQty: true, invoicedQty: true },
      })
    : null;
  throw new CorrectionDryRun({
    read: await c.read?.(tx),
    stock: stockLinesOf(before ?? new Map(), await saleRowsByProduct(tx, orderId)),
    line: line && {
      qty: Number(line.qty),
      deliveredQty: Number(line.deliveredQty),
      invoicedQty: Number(line.invoicedQty),
    },
    commissionRows: await tx.commissionAdjustment.count({
      where: { accrual: { invoice: { orderId } } },
    }),
    ledgerRows: await tx.regulatedSalesLedger.count({ where: { orderId } }),
  });
}
