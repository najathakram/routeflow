import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PaymentMethod } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { ReturnCashLeft } from "@routeflow/types";
import { PrismaService } from "../prisma/prisma.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import type { FiledPeriod } from "../regulated/regulated-ledger.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { creditPaymentTargets, lockCreditNotes } from "../credit-notes/credit-note-locks";
import { ledgerDocumentTargets, lockLedgerDocumentRows } from "../regulated/ledger-locks";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { withAfterCommit } from "../common/after-commit";
import {
  alreadyUndone,
  consumed,
  openCashBillInTx,
  othersOverCredited,
  previewCashLeft,
  shownCash,
  takeCashOffInTx,
  writeCashBillInTx,
} from "./cash-left";
import type { UndoReturnDto } from "./dto/undo-return.dto";
import { ReturnsService } from "./returns.service";
import { EXTERNAL_REFUND_METHOD } from "./inline-return-refund";

/** What an undo takes back. The preview and the write both come from planReturnUndo, so they cannot drift (L-425). */
export interface ReturnUndoPlan {
  returnId: string;
  creditNoteId: string;
  creditNoteNumber: string;
  /** The memo's amount that stops being credit (0 when the memo is already void). */
  creditRemoved: number;
  /** Each invoice the memo paid, and how much it owes again. */
  invoices: Array<{ invoiceId: string; invoiceNumber: string; amount: number }>;
  /** Pieces that leave stock again, per product (what receive() restocked). */
  stock: Array<{ productId: string; quantity: number }>;
}

const UNDO_ROW = {
  id: true,
  kind: true,
  status: true,
  orderId: true,
  refundMethod: true,
  refundAmount: true,
  creditNoteId: true,
  returnNumber: true,
} as const;
type UndoRow = {
  id: string;
  kind: string;
  status: string;
  orderId: string | null;
  refundMethod: string | null;
  refundAmount: unknown;
  creditNoteId: string | null;
  returnNumber: string | null;
};

const refuse = (code: string, message: string) => new ConflictException({ code, message });

/** B1660: the refusals, decided on the row (under the Return lock on the write). Returns the memo to undo. */
function undoableNote(row: UndoRow): string {
  if (row.kind === "INLINE")
    throw new BadRequestException(API_ERROR_CODES.INLINE_RETURN_USE_INLINE_ENDPOINTS);
  if (row.status === "CANCELLED") throw new ConflictException("This return is already cancelled.");
  if (row.status !== "REFUNDED")
    throw new BadRequestException("Only a refunded return can be undone. Cancel this one instead.");
  if (row.refundMethod === EXTERNAL_REFUND_METHOD)
    throw refuse(
      API_ERROR_CODES.RETURN_REFUNDED_CASH,
      "This return was refunded in cash, card or check and can't be undone.",
    );
  const amount = Number(row.refundAmount ?? 0);
  if (row.refundMethod !== "CREDIT_NOTE" && (row.creditNoteId || amount > 0.001))
    throw refuse(
      API_ERROR_CODES.RETURN_UNDO_LEGACY,
      "This return is too old to undo here: how it was refunded isn't on file.",
    );
  if (!row.creditNoteId && amount > 0.001)
    throw refuse(
      API_ERROR_CODES.RETURN_UNDO_CREDIT_PENDING,
      "The credit memo for this return is still being made. Try again in a moment.",
    );
  if (!row.creditNoteId)
    throw refuse(
      API_ERROR_CODES.RETURN_UNDO_NOTHING_BILLED,
      "Nothing was billed for this return, so there's no credit to undo. To fix the count, adjust stock in Inventory.",
    );
  return row.creditNoteId;
}

/** The one planning function (B1660 R10): the refusals, then the credit, invoices and stock the undo takes back. */
export async function planReturnUndo(
  db: any,
  row: UndoRow,
  returns: Pick<ReturnsService, "restockPiecesToUndo">,
): Promise<ReturnUndoPlan> {
  const creditNoteId = undoableNote(row);
  const note = await db.creditNote.findFirst({
    where: { id: creditNoteId },
    select: { creditNoteNumber: true, amount: true, status: true },
  });
  const payments: Array<{
    invoiceId: string;
    amount: unknown;
    invoice: { invoiceNumber: string; status: string } | null;
    // scan-ok: draft-payment-not-void — method-scoped to CREDIT_NOTE, never written as DRAFT.
  }> = await db.invoicePayment.findMany({
    where: { creditNoteId, method: PaymentMethod.CREDIT_NOTE, status: { not: "VOID" } },
    select: {
      invoiceId: true,
      amount: true,
      invoice: { select: { invoiceNumber: true, status: true } },
    },
    orderBy: { invoiceId: "asc" },
  });
  if (payments.some((p) => p.invoice?.status === "WRITTEN_OFF"))
    throw refuse(
      API_ERROR_CODES.RETURN_UNDO_WRITTEN_OFF,
      "This credit memo paid an invoice that was written off, so the return can't be undone.",
    );
  const byInvoice = new Map<string, { invoiceId: string; invoiceNumber: string; amount: number }>();
  for (const p of payments) {
    const at = byInvoice.get(p.invoiceId) ?? {
      invoiceId: p.invoiceId,
      invoiceNumber: p.invoice?.invoiceNumber ?? "",
      amount: 0,
    };
    at.amount = roundMoney(at.amount + Number(p.amount));
    byInvoice.set(p.invoiceId, at);
  }
  const pieces = await returns.restockPiecesToUndo(db, `RET-${row.id.slice(0, 8)}`, false);
  return {
    returnId: row.id,
    creditNoteId,
    creditNoteNumber: note?.creditNoteNumber ?? "",
    creditRemoved: !note || note.status === "VOID" ? 0 : roundMoney(Number(note.amount)),
    invoices: [...byInvoice.values()],
    stock: stockLines(pieces),
  };
}

const stockLines = (pieces: Map<string, number>) =>
  [...pieces.entries()]
    .filter(([, q]) => q !== 0)
    .map(([productId, quantity]) => ({ productId, quantity }))
    .sort((a, b) => a.productId.localeCompare(b.productId));

/**
 * B1660 PR-2a: undo a STANDARD return refunded to store credit (owner 2026-12-04, "Yes, same undo"). The return is
 * cancelled, its restock and regulated-ledger reversal are undone, the credit memo is pulled back from every invoice
 * it paid and voided. A cash, card or check refund stays refused. The INLINE undo is InlineReturnsService.cancel.
 */
@Injectable()
export class ReturnUndoService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly returns: ReturnsService,
    readonly creditNotes: CreditNotesService,
    readonly gateway: RouteFlowGateway,
  ) {}

  async preview(id: string): Promise<ReturnUndoPlan & { cash: ReturnCashLeft | null }> {
    const db = this.prisma.forTenant();
    const row = await db.return.findFirst({ where: { id }, select: UNDO_ROW });
    if (!row) throw new NotFoundException("Return not found");
    const plan = await planReturnUndo(db, row as UndoRow, this.returns);
    return {
      ...plan,
      cash: await previewCashLeft(db, this.prisma.getTenantId(), plan.creditNoteId),
    };
  }

  async undo(id: string, user: JwtPayload, dto?: UndoReturnDto) {
    const tenantId = this.prisma.getTenantId();
    const shown = await shownCash(this.prisma, user, dto);
    let voidedNote: Awaited<ReturnType<CreditNotesService["cancelStandaloneInTx"]>>["voided"];
    const result = await withAfterCommit(this.prisma, async (tx: any, after) => {
      voidedNote = undefined; // a retried attempt starts clean
      // The lock sequence is copied from InlineReturnsService.cancel (inline-returns.service.ts, SA-839 F3, W-757,
      // SA-920): Return, then in one sorted pass the Orders and Invoices of the return's and the memo's ledger rows
      // and of the memo's credit payments, then the memo LAST, re-read under it. Unlike the inline cancel, every
      // refusal is decided on the locked row BEFORE the claim, so a refused undo writes nothing.
      await tx.$executeRaw`SELECT id FROM "Return" WHERE id = ${id} FOR UPDATE`;
      const fresh: UndoRow | null = await tx.return.findFirst({ where: { id }, select: UNDO_ROW });
      if (!fresh) throw new NotFoundException("Return not found");
      if (fresh.status === "CANCELLED")
        throw new ConflictException(
          await alreadyUndone(tx, fresh, "This return is already cancelled."),
        );
      const creditNoteId = undoableNote(fresh);
      const ret = await ledgerDocumentTargets(tx, { returnId: id });
      const note = await ledgerDocumentTargets(tx, { creditNoteId });
      const paid = await creditPaymentTargets(tx, creditNoteId);
      const lockedOrders = [
        ...(fresh.orderId ? [fresh.orderId] : []),
        ...ret.orderIds,
        ...note.orderIds,
        ...paid.orderIds,
      ];
      const older = shown?.older ? [shown.older.id] : []; // W-3361: it may pay the new invoice
      const lockedInvoices = [...ret.invoiceIds, ...note.invoiceIds, ...paid.invoiceIds, ...older];
      await lockLedgerDocumentRows(tx, tenantId, {
        orderIds: lockedOrders,
        invoiceIds: lockedInvoices,
      });
      await lockCreditNotes(tx, tenantId, [creditNoteId]);
      const now = await creditPaymentTargets(tx, creditNoteId);
      const orders = new Set(lockedOrders);
      const invoices = new Set(lockedInvoices);
      if (now.orderIds.some((o) => !orders.has(o)) || now.invoiceIds.some((i) => !invoices.has(i)))
        throw refuse(
          API_ERROR_CODES.RETURN_CANCEL_RETRY,
          "This return changed while it was being undone. Try again.",
        );
      const plan = await planReturnUndo(tx, fresh, this.returns);

      const claimed = await tx.return.updateMany({
        where: { id, status: "REFUNDED", refundMethod: "CREDIT_NOTE", creditNoteId },
        data: { status: "CANCELLED" },
      });
      if (claimed.count === 0) throw new ConflictException("This return is already cancelled.");
      const moved = await this.returns.undoReturnStockAndLedgerInTx(tx, fresh, user);
      let amendedPeriod: FiledPeriod | null = moved.amendedPeriod;
      // Pulls back every live payment of this ONE memo and voids it; RETURN_CREDIT_CONSUMED if some use can't be traced.
      // W-3361: what was paid out of it moves off first and is billed.
      const bill = await openCashBillInTx({ door: this, tx, after, tenantId, user, shown });
      const ownCash = await takeCashOffInTx(bill, { ...fresh, creditNoteId });
      if (ownCash && (await othersOverCredited(tx, creditNoteId))) throw consumed();
      const cashInvoice = await writeCashBillInTx(bill);
      const cancelledNote = await this.creditNotes.cancelStandaloneInTx(tx, creditNoteId);
      amendedPeriod ??= cancelledNote?.amendedPeriod ?? null;
      voidedNote = cancelledNote?.voided;
      await tx.orderCreditNote.deleteMany({ where: { creditNoteId } });
      const cancelled = await tx.return.findUnique({ where: { id } });
      // the stock answer is what the moved block WROTE (its scan runs after the parked delete, under the stock lock)
      const undo = { ...plan, stock: stockLines(moved.undo), restored: cancelledNote.restored };
      return { ...cancelled, amendedPeriod, ...(cashInvoice && { cashInvoice }), undo };
    });
    // B548: announced once the transaction has committed, never from inside it.
    if (voidedNote) this.gateway.emitCreditNoteVoided(tenantId, voidedNote);
    return result;
  }
}
