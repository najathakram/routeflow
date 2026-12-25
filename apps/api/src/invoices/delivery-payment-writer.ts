import { Logger } from "@nestjs/common";
import { CheckStatus, InvoiceStatus, Prisma } from "@prisma/client";
import { invoiceAllocationTarget, planAllocation, roundMoney } from "@routeflow/pricing";
import { randomUUID } from "crypto";
import type { AfterCommit } from "../common/after-commit";
import * as advWrite from "../customers/advance-balance-write"; // the one advance writer (W-1556)
import { tenantTimeZone } from "../common/tenant-time-zone";
import type { RouteFlowGateway } from "../gateways/routeflow.gateway";
import type { PrismaService } from "../prisma/prisma.service";
import type { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { flagUnconfirmedOverReserved } from "./confirmed-basis";
import * as du from "./invoice-display-unit";
import { recordIssuedOutOfStep } from "./invoice-order-match";
import { statusFromPayments } from "./invoice-status";
import { PAYABLE } from "./invoice-status-sets";
import { isSourceOnlyMethod } from "./payment-method-rules";
import { CONFIRMED_PAYMENT } from "./payment-predicates";
import { createPaymentRowInTx, recorderActor, type PaymentRecorder } from "./payment-row-writer";
import { auditInvoiceMarkedSent } from "./invoice-audit";

const logger = new Logger("DeliveryPaymentWriter");

export interface DeliveryPaymentDeps {
  prisma: PrismaService;
  gateway: RouteFlowGateway;
  commissionEngine: CommissionEngineService;
  nextPaymentNumberInTx: (tx: any) => Promise<string>;
}

export interface DeliveryPaymentResult {
  applied: number;
  invoiceIds: string[];
  paymentIds: string[];
  excess: number;
  advancePaymentId: string | null;
}

const NOTHING: DeliveryPaymentResult = {
  applied: 0,
  invoiceIds: [],
  paymentIds: [],
  excess: 0,
  advancePaymentId: null,
};

/**
 * A driver-collected payment at stop completion (`InvoicesService.recordDeliveryPaymentInTx` delegates here; W-1503
 * A4 moved it out of the capped service). The target invoices are resolved SERVER-side from the delivered orders: the
 * phone never sends an invoice id. Runs INSIDE the caller's transaction, so it is atomic with stop completion.
 *
 * 1. The orders' payable invoices (non-VOID, non-WRITTEN_OFF) are the candidates.
 * 2. They are locked in ONE statement, id-sorted (db-locks.ts's consistent-order rule), then re-read under the lock:
 *    status, total and CONFIRMED payments (SA-404f N1: one voided or written off meanwhile drops out, F03/R1).
 * 3. `planAllocation` (`@routeflow/pricing`) spreads the lump sum in `ALLOCATION_ORDER` (invoice date first), capped
 *    at each invoice's balance: the same order as every payment screen. No grant, preview or `seenBalance`: the server
 *    plans and writes under one lock, so nothing it reads can be stale.
 * 4. Each row is written the canonical way (an InvoicePayment row, status from the CONFIRMED sum; a DRAFT pending
 *    mirror is finalized to SENT and its display units frozen, SA-827 / SA-1029). When the stop's invoices belong to
 *    exactly one customer and the plan writes 2 or more rows, the rows share one random `paymentGroupId`, like an
 *    office receipt (W-1899 D2): one tender over several invoices. A one-row collection, or a stop with more than one
 *    customer, writes no group (a group never spans customers).
 * 5. The residual over-collection becomes an AdvancePayment when the orders resolve to exactly one customer, linked
 *    (`sourcePaymentId`) to the stop's first written payment row (SA-879 / B839; W-1899 D2: always, so a void or a
 *    bounce of the receipt finds and takes back the credit it kept), or unlinked when no invoice took money. A
 *    multi-customer stop books none; the caller warns on the returned `excess`.
 *
 * @param by the recorder of every row this writes (`recorderOf(user, "STOP")`); required, no default.
 * @param context optional `{ runId, stopId }`, only to tag the advance's `reference` (`RUN:<runId>:STOP:<stopId>`).
 */
export async function recordDeliveryPayment(
  deps: DeliveryPaymentDeps,
  tx: any,
  after: AfterCommit, // #2175: the caller's queue; its transaction owns the flush
  orderIds: string[],
  amount: number,
  method: string,
  catalog: du.DisplayUnitCatalog | null, // SA-967: loaded BEFORE the tx (loadUnitCatalog); null = legacy
  baseLabels: ReadonlyMap<string, string> | null, // SA-1029: loaded BEFORE the tx (loadBaseLabels)
  by: PaymentRecorder, // W-1503 K2a: who collected it (the stop's driver, or the office user who completed it)
  context?: { runId?: string; stopId?: string },
): Promise<DeliveryPaymentResult> {
  const tz = await tenantTimeZone(deps.prisma); // SA-495a: the tenant's due day, once per call
  if (!(amount > 0) || orderIds.length === 0) return { ...NOTHING };
  // CREDIT_NOTE/ADVANCE must debit a source balance (see recordPayment); a driver's at-door collection is never one
  // (On-account sends amount 0), so refuse to book a phantom payment rather than bypass the source debit.
  if (isSourceOnlyMethod(method)) return { ...NOTHING };

  // 1. Candidates. A written-off bad debt must not swallow the cash (recomputeStatus can't advance it).
  const candidates: { id: string; customerId: string }[] = await tx.invoice.findMany({
    where: { orderId: { in: orderIds }, status: { in: PAYABLE } },
    select: { id: true, customerId: true },
  });
  // No early return when there are none: the whole amount then becomes `excess` and is booked as an advance below.

  // 2. One id-sorted lock, then the fresh read under it.
  const ids = [...new Set(candidates.map((c) => c.id))].sort();
  let locked: any[] = [];
  const paidOf = new Map<string, number>();
  if (ids.length > 0) {
    await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
    locked = await tx.invoice.findMany({
      where: { id: { in: ids }, status: { in: PAYABLE } },
      select: {
        id: true,
        total: true,
        status: true,
        dueDate: true,
        invoiceNumber: true,
        customerId: true,
        orderId: true,
        tenantId: true,
        issueDate: true,
        createdAt: true,
      },
    });
    const confirmed: { invoiceId: string; amount: unknown }[] = locked.length
      ? await tx.invoicePayment.findMany({
          where: { invoiceId: { in: locked.map((i) => i.id) }, ...CONFIRMED_PAYMENT },
          select: { invoiceId: true, amount: true },
        })
      : [];
    for (const p of confirmed)
      paidOf.set(p.invoiceId, (paidOf.get(p.invoiceId) ?? 0) + Number(p.amount));
  }

  // 3. The one planner, in ALLOCATION_ORDER.
  const plan = planAllocation({
    total: roundMoney(amount),
    // A4 Lens 12-03: only rows with a balance take one of the planner's row slots (a PAID or zero row never does).
    targets: locked
      .map((inv) =>
        invoiceAllocationTarget({
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          issueDate: inv.issueDate,
          createdAt: inv.createdAt,
          balanceDue: roundMoney(Number(inv.total) - (paidOf.get(inv.id) ?? 0)),
        }),
      )
      .filter((t) => t.balance > 0.001),
    fillRest: true,
  });
  if (!plan.ok) throw new Error(`recordDeliveryPayment: plan refused (${plan.code})`); // no pins: unreachable
  if (plan.truncated)
    logger.warn(
      `Stop payment over more than the planner's row cap: ${locked.length} payable invoices; the rest is excess.`,
    );

  // 4. Write each planned row.
  const byId = new Map(locked.map((inv) => [inv.id as string, inv]));
  const invoiceIds: string[] = [];
  const paymentIds: string[] = [];
  // W-1899 D2: one receipt = one group id, only when one customer's stop takes money on 2+ invoices.
  const paymentGroupId =
    plan.rows.length >= 2 && new Set(candidates.map((c) => c.customerId)).size === 1
      ? randomUUID()
      : null;
  for (const row of plan.rows) {
    const inv = byId.get(row.id)!;
    const total = Number(inv.total);
    const alreadyPaid = paidOf.get(inv.id) ?? 0;
    const applyHere = row.amount;
    // A delivered+paid order's invoice is genuinely issued; finalize a DRAFT pending mirror so the status can move.
    const wasDraft = inv.status === InvoiceStatus.DRAFT;
    const baseStatus = wasDraft ? InvoiceStatus.SENT : inv.status;

    const paymentNumber = await deps.nextPaymentNumberInTx(tx);
    const pay = await createPaymentRowInTx(
      tx,
      {
        invoiceId: inv.id,
        amount: applyHere,
        method: method as any,
        paidAt: new Date(),
        status: "PAID" as any,
        paymentNumber,
        checkStatus: method === "CHECK" ? CheckStatus.RECORDED : null,
        ...(paymentGroupId ? { paymentGroupId } : {}),
      },
      by,
      paymentIds.length > 0,
    );
    // W-769 (W-707 folded): the confirmed basis and the spill stay; the displaced unconfirmed rows are flagged
    const at = { id: inv.id, tenantId: deps.prisma.getTenantId(), total };
    await flagUnconfirmedOverReserved(tx, at, pay.id);

    const newStatus = statusFromPayments(
      alreadyPaid + applyHere,
      total,
      inv.dueDate,
      baseStatus,
      tz,
      "NOT_PAID",
    );
    await tx.invoice.update({
      where: { id: inv.id },
      data: {
        status: newStatus,
        paidAt: newStatus === InvoiceStatus.PAID ? new Date() : null,
        ...(wasDraft ? { sentAt: new Date() } : {}),
      },
    });
    if (wasDraft) {
      await du.freezeIssueUnitsFromCatalog(tx, inv, catalog); // SA-827
      await du.writeIssueBaseLabels(tx, inv.id, inv.tenantId, baseLabels); // SA-1029: its own call, so no early return gates the word
      await recordIssuedOutOfStep(tx, inv.tenantId, inv); // B1659 F-5: money in hand is never refused; an out-of-step issue is recorded
      await auditInvoiceMarkedSent(tx, inv, recorderActor(by));
    }
    await deps.commissionEngine.syncInvoiceCommissionSafe(inv.id, tx);
    after.defer(deps.gateway).emitInvoiceUpdated(deps.prisma.getTenantId(), {
      invoiceId: inv.id,
      invoiceNumber: inv.invoiceNumber,
      customerId: inv.customerId,
      status: newStatus,
      total,
    });
    invoiceIds.push(inv.id);
    paymentIds.push(pay.id);
  }

  // 5. Never drop a residual over-collection.
  const excess = plan.excess;
  let advancePaymentId: string | null = null;
  if (excess > 0.001) {
    // Prefer the candidates' customer; with none, fall back to the orders so the amount still resolves a customer.
    const customerIds =
      candidates.length > 0
        ? new Set(candidates.map((i) => i.customerId))
        : new Set(
            (
              await tx.order.findMany({
                where: { id: { in: orderIds } },
                select: { customerId: true },
              })
            ).map((o: any) => o.customerId),
          );
    if (customerIds.size === 1) {
      const [customerId] = customerIds;
      const advance = await advWrite.createAdvanceInTx(
        tx,
        {
          customerId,
          amount: excess,
          balance: excess,
          method: method as any,
          receivedAt: new Date(),
          reference: context?.runId ? `RUN:${context.runId}:STOP:${context.stopId}` : null,
          sourcePaymentId: paymentIds[0] ?? null, // W-1899 D2: the first written row; null when no invoice took money
          notes: `Driver at-door over-collection — collected ${amount}, applied ${plan.allocated} to invoice(s) ${invoiceIds.join(",")}; orders ${orderIds.join(",")}.`,
        },
        by,
        advWrite.doorAdvanceAudit(invoiceIds, context), // W-1504 PR-3a: the customer-credit.created row
      );
      advancePaymentId = advance.id;
    }
    // size !== 1 (0 orders resolved, or a multi-customer anomaly): no advance; the caller warns on `excess`.
  }
  return { applied: plan.allocated, invoiceIds, paymentIds, excess, advancePaymentId };
}
