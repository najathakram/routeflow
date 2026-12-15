import { BadRequestException, ConflictException, Logger, NotFoundException } from "@nestjs/common";
import { CheckStatus, InvoiceStatus, Prisma } from "@prisma/client";
import { OVERPAID_EPSILON, roundMoney } from "@routeflow/pricing";
import { randomUUID } from "crypto";
import { assertRefsInTenant } from "../common/assert-refs-in-tenant";
import { createAdvanceInTx } from "../customers/advance-balance-write";
import { paidInstantOf, settledInstantOf } from "../common/paid-instant";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { retryOnTxConflict } from "../common/tx-retry";
import { assertOrderReviewed } from "../orders/offline/order-review-gate";
import type { PrismaService } from "../prisma/prisma.service";
import type { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { assertAllocationBasis, freshAllocationBalance } from "./allocation-guard";
import { assertUnconfirmedAllocationFits, flagUnconfirmedOverReserved } from "./confirmed-basis";
import type {
  StandalonePaymentDto,
  StandalonePaymentOpts,
  StandalonePaymentResult,
} from "./dto/create-invoice.dto";
import { auditDeliberateOverpayment } from "./invoice-audit";
import { assertStandalonePayable, lockInvoicesForPayment } from "./invoice-send-guard";
import { statusFromPayments } from "./invoice-status";
import {
  HAND_SPLIT_MODE,
  checkHandSplit,
  mayHandSplit,
  planScopeOf,
  withFreshPlan,
} from "./payment-allocation.service";
import { resolveCheckFields } from "./payment-check-fields";
import { CONFIRMED_PAYMENT, sumConfirmed } from "./payment-predicates";
import { createPaymentRowInTx } from "./payment-row-writer";
import { assertDraftHasNoExcess, standaloneAllocationTotals } from "./standalone-payment-totals";

const logger = new Logger("StandalonePaymentWriter");

/** #2293: round a nullable money field; `null` (clear) and `undefined` (leave as is) pass through. */
export const roundMoneyOrNull = (v: number | null | undefined) => (v == null ? v : roundMoney(v));

/**
 * The standalone (bulk-allocation) payment writer, moved VERBATIM out of InvoicesService (W-1471 A0, size ratchet).
 * Not a Nest provider: `recordStandalonePayment` builds one per call from its own collaborators and keeps the
 * Idempotency-Key claim around it, so no module or spec provider list changes. `nextPaymentNumber` stays on the
 * service (B269: the number block is reserved outside the payment transaction).
 */
export class StandalonePaymentWriter {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commissionEngine: CommissionEngineService,
    private readonly nextPaymentNumber: (
      count: number,
    ) => Promise<{ tenantShort: string; start: number }>,
  ) {}

  async writeStandalonePayment(dto: StandalonePaymentDto, opts: StandalonePaymentOpts) {
    // CREDIT_NOTE / ADVANCE are written only by the dedicated apply actions (they debit the source balance): refused
    // here with the invoice record's message, before any read or write.
    if ((dto.method as string) === "CREDIT_NOTE" || (dto.method as string) === "ADVANCE") {
      throw new BadRequestException(
        "Use the dedicated 'Apply Credit Note' or 'Apply Advance Payment' actions for these methods so the source balance is properly debited.",
      );
    }
    const tz = await tenantTimeZone(this.prisma); // SA-495a: the tenant's due day, once per call
    const paymentGroupId = randomUUID();
    const paidAt = paidInstantOf(dto.paidAt, tz); // SA-943: tenant-local day, today = now
    // One bank date for the whole allocation group — the money landed once.
    const settledAt = settledInstantOf(dto.settledAt, tz);
    const status = dto.status ?? "PAID";
    // B769 / SA-112: rounded totals, and Σ allocations ≤ payment — refused before any write.
    const { excess } = standaloneAllocationTotals(dto);
    assertDraftHasNoExcess(status, excess); // B1385: a draft's leftover must never become an advance
    // 681 (R5-5): the AdvancePayment below stores dto.customerId, and `allocations: []` (an advance-only receipt)
    // skips the per-allocation customer match, so the customer is proven here at the writer, before the payment
    // number is reserved and before the tx opens. Covers the payment-request callers too. No ArrayMinSize.
    await assertRefsInTenant(this.prisma, { customerIds: [dto.customerId] });

    // Standalone reservation, committed BEFORE the payment tx opens (B269): a
    // rolled-back booking burns the reserved block instead of re-minting the
    // same number on retry, and a null tenant is refused instead of falling
    // back to the shared "singleton" counter (which is how two tenants' first
    // settlements used to collide on the GLOBAL paymentNumber unique).
    const { tenantShort, start } = await this.nextPaymentNumber(dto.allocations.length);
    // W-1503 A3: only the staff record route sets `handSplit`; the grant is read once, outside the retried tx.
    const hand = opts.handSplit && {
      at: planScopeOf(this.prisma),
      mayHand: await mayHandSplit(this.prisma, opts.handSplit.principal),
      mode: opts.handSplit.mode ?? HAND_SPLIT_MODE,
      label: `standalone payment group=${paymentGroupId}`,
    };
    const handReq = {
      customerId: dto.customerId,
      totalAmount: dto.totalAmount,
      allocations: dto.allocations,
      scopeInvoiceIds: dto.scopeInvoiceIds,
      firstInvoiceId: dto.firstInvoiceId,
    };

    // #2472 (1): a multi-invoice payment can deadlock (40P01) with completeWithPayment — re-run it.
    // W-769: displaced rows are collected per attempt (a retried tx starts empty) and handed out once, after commit
    let displacedRun: Array<[string, string[]]> = [];
    const committed = await retryOnTxConflict(`standalone payment group=${paymentGroupId}`, () =>
      this.prisma.tenantTransaction(async (tx) => {
        displacedRun = [];
        await opts?.claim?.(tx); // SA-824: the key claim is the FIRST statement (throws, unwritten, when held)
        // B311: the buyer/online path's anti-overpay guard reads the invoice's balance and
        // THEN checks it — with no row lock between the two, a concurrent office payment on the
        // same invoice could commit in between, and this check would still pass against the
        // STALE balance it already read, overpaying the invoice exactly like B310's wallet race.
        // Lock every allocation's invoice FIRST, all in ONE statement in id-sorted order —
        // Opus review (F39): taking them one at a time inside the loop below (in whatever order
        // the caller's `allocations` array happens to list them) would let two concurrent
        // multi-allocation calls acquire the same two rows in opposite orders and deadlock
        // (db-locks.ts's "take rows in a consistent order" rule). Plain blocking `FOR UPDATE`,
        // not the house `lockRowsNoWait` NOWAIT primitive: the competing office payment takes NO
        // explicit lock of its own — it just INSERTs an InvoicePayment, which only holds `FOR KEY
        // SHARE` on the parent Invoice row — and `FOR NO KEY UPDATE` does NOT conflict with `FOR
        // KEY SHARE`, so NOWAIT here would not actually exclude that writer; `FOR UPDATE` does.
        // SA-404f F1: now UNCONDITIONAL, and Order → Invoice (SA-214) — every standalone payment,
        // not only the buyer path, reads its invoices' status under the lock a void also takes.
        await lockInvoicesForPayment(
          tx,
          dto.allocations.map((a) => a.invoiceId),
        );

        // W-1471 A2 (SA-1549): today's per-row checks run for EVERY row first, then the allocation guard, and only
        // then the writes, so a refusal writes nothing (the key claim rolls back with the tx).
        const listed: any[] = [];
        for (const alloc of dto.allocations) {
          // Validate invoice belongs to customer and is not voided. F03/R1:
          // CONFIRMED (PAID) rows only feed the balance check below.
          const invoice = await tx.invoice.findFirst({
            where: { id: alloc.invoiceId, customerId: dto.customerId },
            include: { payments: { where: CONFIRMED_PAYMENT } },
          });
          if (!invoice)
            throw new NotFoundException(`Invoice ${alloc.invoiceId} not found for customer`);
          assertStandalonePayable(invoice.status, alloc.invoiceId, opts?.source); // B1396: LOCKED row
          // SA-1124 PR-1b: staff money waits for the price review; money that already moved at the processor never does
          if (opts?.source !== "STRIPE_SETTLE" && invoice.orderId)
            await assertOrderReviewed(tx, invoice.orderId);
          listed.push(invoice);
        }
        // The fresh balance is the invoice list's figure, read under the lock above (it replaces the inline
        // total - Σ confirmed math the buyer path used). WITHIN_BALANCE: the buyer paths' allocation was computed
        // outside the row locks, so a concurrent payment can stale it; on a refusal the caller recomputes and retries.
        let unchecked: string[];
        try {
          ({ unchecked } = assertAllocationBasis(
            opts.allocationCheck,
            dto.allocations.map((alloc, i) => ({
              invoiceId: alloc.invoiceId,
              invoiceNumber: listed[i].invoiceNumber,
              amount: alloc.amount,
              seenBalance: alloc.seenBalance,
              balance: freshAllocationBalance(listed[i]),
            })),
          ));
        } catch (e) {
          // W-1503 A3 (= M1-10): the staff 409 carries the fresh plan for the same hand-set pins and scope.
          if (hand && e instanceof ConflictException)
            throw await withFreshPlan(tx, hand.at, e, handReq);
          throw e;
        }
        if (unchecked.length > 0)
          logger.warn(
            `standalone payment group=${paymentGroupId}: no seenBalance on ${unchecked.join(", ")} (an old client; required from A7)`,
          );
        // W-1503 A3 step 5: the staff list against the plan over the fresh open set, before the first write.
        if (hand) await checkHandSplit(tx, handReq, hand);

        const payments: any[] = [];
        for (let i = 0; i < dto.allocations.length; i++) {
          const alloc = dto.allocations[i];
          const paymentNumber = `PAY-${tenantShort}-${String(start + i).padStart(4, "0")}`;
          const invoice = listed[i];

          // W-769 (SA-922 answer 1): an unconfirmed (DRAFT) allocation must fit CAPACITY (#3645); a PAID one is [L-O2]'s
          // CONFIRMED_BASIS_ALLOW_OVERPAY (never refused by an unconfirmed row; the rows it displaces are flagged below)
          await assertUnconfirmedAllocationFits(
            tx,
            { id: alloc.invoiceId, total: invoice.total },
            roundMoney(alloc.amount),
            status,
          );
          const payment = await createPaymentRowInTx(
            tx,
            {
              invoiceId: alloc.invoiceId,
              amount: roundMoney(alloc.amount),
              method: dto.method as any,
              paidAt,
              settledAt,
              bankCharges: roundMoneyOrNull(dto.bankCharges),
              ...resolveCheckFields(dto), // W-1474 R2: reference + check columns
              notes: dto.notes,
              status: status as any,
              paymentNumber,
              paymentGroupId,
              checkStatus: dto.method === "CHECK" ? CheckStatus.RECORDED : null,
            },
            opts.by,
          );
          payments.push(payment);

          // #2255 / SA-404d R2: EVERY payment updates its Invoice row in this tx, unconditionally — a
          // PENDING/DRAFT payment is blocking money too, and the real UPDATE takes the row lock, so a
          // concurrent void conflicts (40001) and its retry re-reads it (the #2258 writer invariant).
          let invoiceData: Prisma.InvoiceUpdateInput = { updatedAt: new Date() };
          if (status === "PAID") {
            const at = { id: alloc.invoiceId, tenantId: invoice.tenantId, total: invoice.total };
            const displaced = await flagUnconfirmedOverReserved(tx, at, payment.id);
            if (displaced.length > 0) displacedRun.push([alloc.invoiceId, displaced]);
            // F03/R1: CONFIRMED (PAID) rows only feed recomputeStatus.
            const allPayments = await tx.invoicePayment.findMany({
              where: { invoiceId: alloc.invoiceId, ...CONFIRMED_PAYMENT },
            });
            const totalPaid = sumConfirmed(allPayments);
            // [L-O2] the ONE "PAID" caller: the operator's deliberate overpayment stays PAID, audited.
            const newStatus = statusFromPayments(
              totalPaid,
              Number(invoice.total),
              invoice.dueDate,
              invoice.status,
              tz,
              "PAID",
            );
            const overpaidBy = roundMoney(totalPaid - Number(invoice.total));
            if (overpaidBy > OVERPAID_EPSILON)
              await auditDeliberateOverpayment(tx, {
                invoiceId: alloc.invoiceId,
                paymentGroupId,
                overpaidBy,
                actor: opts?.actor ?? null,
              });
            invoiceData = {
              status: newStatus,
              paidAt: newStatus === InvoiceStatus.PAID ? new Date() : null,
            };
          }
          await tx.invoice.update({ where: { id: alloc.invoiceId }, data: invoiceData });
        }

        // Commission hook: the payments-modal / buyer-allocation path creates PAID
        // payments across many invoices — each one's payable must move with the
        // cash in the SAME tx (otherwise it lags until the reconciliation cron).
        for (const alloc of dto.allocations) {
          await this.commissionEngine.syncInvoiceCommissionSafe(alloc.invoiceId, tx);
        }

        // Handle excess amount → create AdvancePayment (rounded up front, SA-112)
        const advance =
          excess > 0.001 &&
          (await createAdvanceInTx(
            tx,
            {
              customerId: dto.customerId,
              amount: excess,
              balance: excess,
              method: dto.method as any,
              reference: resolveCheckFields(dto).reference, // W-1474 R2: an advance has no check columns
              notes: dto.notes,
              receivedAt: paidAt,
              sourcePaymentId: payments[0]?.id ?? null, // SA-879: the group's own excess, linked to its first row
            },
            opts.by,
            // W-1504 R7: the payments it came from and the invoices they paid
            {
              refs: [
                ...payments.map((p) => ({ type: "InvoicePayment", id: p.id })),
                ...dto.allocations.map((a) => ({ type: "Invoice", id: a.invoiceId })),
              ],
            },
          ));

        const result: StandalonePaymentResult = {
          payments,
          paymentGroupId,
          excess: Math.max(0, excess),
        };
        // SA-824: the excess advance's id rides beside the result (the response shape is unchanged).
        await opts?.inTx?.(tx, result, { advancePaymentId: advance ? advance.id : null });
        return result;
      }),
    );
    for (const [invoiceId, ids] of displacedRun) opts?.onDisplaced?.(invoiceId, ids);
    return committed;
  }
}
