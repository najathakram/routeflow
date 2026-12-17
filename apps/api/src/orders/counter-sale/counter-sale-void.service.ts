import { ForbiddenException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { OrderStatus } from "@prisma/client";
import type { CounterSaleHandBack, CounterSaleVoidResponse } from "@routeflow/types";
import { AfterCommit } from "../../common/after-commit";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { LockTimeoutError, LockUnavailableError, withAdvisoryLock } from "../../common/db-locks";
import { retryStockTx, txConflictState } from "../../common/tx-retry";
import { tenantTimeZone } from "../../common/tenant-time-zone";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { COUNTER_VOID_WINDOW, voidWindowAllows } from "../../auth/permissions/staff-capabilities";
import { AUDIT_ACTIONS } from "../../audit/audit-actions.constant";
import { RouteFlowGateway } from "../../gateways/routeflow.gateway";
import { counterPay } from "../../invoices/counter-payment-guard";
import { assertNoCashRefundOnOrder } from "../../invoices/invoice-cash-refund-guard";
import { InvoicesService } from "../../invoices/invoices.service";
import { PrismaService } from "../../prisma/prisma.service";
import { clearUnevidencedDelivered, unevidencedDeliveredFloor } from "../delivered-stamp";
import { lockOrderAndInvoicesInTx } from "../order-cancel-impact";
import { assertStaffMay } from "./till-permission.guard";
import { OrdersService } from "../orders.service";
import { saleVoidedConflict, storedSaleState } from "../sale-replay-guard";
import { firstWrittenOff, writtenOffLocked } from "../../invoices/written-off-rule";
import type { CounterSaleVoidDto } from "./counter-sale-void.dto";
import {
  counterVoidBusy,
  counterVoidForeignPayment,
  counterVoidHasReturn,
  counterVoidNotToday,
} from "./counter-sale-void-errors";
import { handBackOf } from "./counter-sale-void-handback";
import { tenantDayWindow } from "./counter-sale-void-window";
import { registerKeyOfOrder } from "../../returns/counter-close-lock";
import { counterCloseShared } from "./counter-tender-window";
import { isCounterTenderRow, isForeignPaymentRow } from "./counter-tender-row";
import { paymentAuditActor } from "../../invoices/payment-audit";

/** The void only ever sees a counter-sale order (step 1 refuses any other): the kind the tender predicate must be told. */
const COUNTER_ORDER = { counterSale: true } as const;

/** How long a void waits for the sale's counter-tender lock before answering 503 (SA-762r F2, G6). */
const VOID_LOCK_WAIT_MS = 10_000;

/**
 * POST /orders/counter-sale/:orderId/void (SA-762r Ruling B): void today's counter sale in ONE Serializable
 * transaction: its counter tender payments, its invoices and the order (stock goes back), with one audit row.
 * Nothing new is implemented here: the payment void is `InvoicesService.voidPaymentInTx` (the one payment-void
 * writer) and the order unwind is `OrdersService.cancelOrderInTx` (the same body the office cancel runs).
 *
 * Locks: `counter-tender` advisory lock keyed on the order (the SAME lock the tender takes, so a void and a
 * same-key tender replay serialize) plus the SHARED end-of-day close lock of the order's register on the same pinned
 * connection (`sharedAlso`, like the tender; lock order counter-tender -> counter-close -> Order/Invoice rows). Under both,
 * before any write, the void refuses 409 COUNTER_SALE_DAY_CLOSED when the sale's own time or any tender payment it reverses
 * is dated inside a closed window of the register: a closed day's totals never move. It wraps `retryStockTx(tenantTransaction(Serializable))`; inside the tx the row
 * order is Order -> Invoice -> Product. A lock timeout or an unavailable lock connection is a 503
 * COUNTER_SALE_VOID_BUSY with nothing written. No in-process lock, no order-merge/customer lock, and no tx is
 * threaded into updateOrderItems. Gateway emits are queued and flushed after the commit.
 *
 * Idempotent: a sale that is CANCELLED with a COUNTER_SALE_VOIDED audit row answers 200 {replayed:true} with that
 * row's handBack; a sale dead any other way (cancelled in the office, every invoice VOID) is 409 COUNTER_SALE_VOIDED.
 */
@Injectable()
export class CounterSaleVoidService {
  private readonly logger = new Logger(CounterSaleVoidService.name);

  constructor(
    private readonly orders: OrdersService,
    private readonly invoices: InvoicesService,
    private readonly prisma: PrismaService,
    private readonly gateway: RouteFlowGateway,
  ) {}

  async voidSale(
    orderId: string,
    dto: CounterSaleVoidDto,
    user: JwtPayload,
  ): Promise<CounterSaleVoidResponse> {
    // forTenant() and the tx scoping are UNSCOPED without a tenant: refuse, like ring() and by-key.
    if (!this.prisma.getTenantId()) {
      throw new ForbiddenException("Voiding a counter sale requires a tenant-scoped session");
    }
    // W-870: an OPERATOR's denied groups are read live, like the till guard (an admin who switched ORDERS off).
    await assertStaffMay(this.prisma, user, "VOID_SALE");
    // A tenant-scoped read BEFORE any lock: another tenant's id (or an ordinary order) is a plain 404 and never
    // takes a lock. The same checks run again under the lock below.
    const known = await this.prisma.forTenant().order.findFirst({
      where: { id: orderId, counterSale: true },
      select: { id: true, counterSale: true, registerKey: true },
    });
    if (!known) throw saleNotFound();

    try {
      const locked = await withAdvisoryLock(
        {
          family: "counter-tender",
          key: orderId,
          mode: "wait",
          waitMs: VOID_LOCK_WAIT_MS,
          sharedAlso: counterCloseShared(this.prisma.getTenantId(), known),
        },
        () => this.voidLocked(orderId, dto.reason, user),
      );
      if (!locked.acquired)
        throw new LockTimeoutError("counter-tender", orderId, VOID_LOCK_WAIT_MS);
      return locked.value;
    } catch (e) {
      // Nothing was written in any of these: the clerk retries the same call. Errors from inside the locked
      // section (the coded refusals) are not lock errors and propagate untouched.
      if (
        e instanceof LockTimeoutError ||
        e instanceof LockUnavailableError ||
        txConflictState(e) ||
        isStockLockUnavailable(e)
      ) {
        this.logger.warn(`counter sale void ${orderId}: not completed (${(e as Error).message})`);
        throw counterVoidBusy();
      }
      throw e;
    }
  }

  private async voidLocked(
    orderId: string,
    reason: string,
    user: JwtPayload,
  ): Promise<CounterSaleVoidResponse> {
    const after = new AfterCommit();
    // SA-767 R6: the void re-takes stock, so a lock wait (55P03) or an expired tx budget (P2028) is retried too
    const result = await retryStockTx(`counter sale void order=${orderId}`, () =>
      this.prisma.tenantTransaction(
        (tx) => {
          after.reset(); // a retried attempt never re-sends the emits of one that rolled back
          return this.voidInTx(tx, after, orderId, reason, user);
        },
        { isolationLevel: "Serializable", timeout: 15_000 },
      ),
    );
    after.flush();
    return result;
  }

  private async voidInTx(
    tx: any,
    after: AfterCommit,
    orderId: string,
    reason: string,
    user: JwtPayload,
  ): Promise<CounterSaleVoidResponse> {
    // 1. Lock the Order, then its live Invoices (id order).
    const invoiceIds = await lockOrderAndInvoicesInTx(tx, orderId);

    // 2. Under the lock: a counter sale of this tenant (tx is tenant-scoped), else 404.
    const order = await tx.order.findFirst({
      where: { id: orderId },
      select: {
        id: true,
        orderNumber: true,
        customerId: true,
        status: true,
        counterSale: true,
        registerKey: true,
        createdAt: true,
        routeRunStopId: true,
      },
    });
    if (!order || order.counterSale !== true) throw saleNotFound();

    // 3. Dead already: voided here (replay the stored answer) or any other way (definitive 409).
    const allInvoices: Array<{ status: string; invoiceNumber: string | null }> =
      await tx.invoice.findMany({
        where: { orderId },
        select: { status: true, invoiceNumber: true },
        orderBy: { id: "asc" },
      });
    if (
      storedSaleState(
        order.status,
        allInvoices.map((i) => i.status),
      ) === "voided"
    ) {
      const prior = await tx.auditLog.findFirst({
        where: {
          action: AUDIT_ACTIONS.COUNTER_SALE_VOIDED,
          entityType: "Order",
          entityId: orderId,
        },
        orderBy: { createdAt: "desc" },
        select: { meta: true },
      });
      if (order.status === OrderStatus.CANCELLED && prior) {
        const handBack = (prior.meta as { handBack?: CounterSaleHandBack } | null)?.handBack;
        return { voided: true, replayed: true, handBack: handBack ?? {} };
      }
      throw saleVoidedConflict();
    }

    // 3b. W-1797: a written-off sale is never voided. Refused here, before the tender voids and every other write.
    const writtenOff = firstWrittenOff(allInvoices);
    if (writtenOff) throw writtenOffLocked("counter-void", writtenOff.invoiceNumber);

    // 4. W21b guard: money already handed back in cash cannot be reversed again (409 ORDER_HAS_CASH_REFUND). It reads
    // every live invoice's lines and the order's standard returns, so it covers the invoice-level refusal too.
    await assertNoCashRefundOnOrder(tx, orderId);

    // 5. Any return on the sale (as the carrying order, or as the order its goods were sold on).
    const hasReturn = await tx.return.findFirst({
      where: { OR: [{ orderId }, { items: { some: { sourceOrderId: orderId } } }] },
      select: { id: true },
    });
    if (hasReturn) throw counterVoidHasReturn();

    // 6. Money the counter did not take (credit note, advance, office payment, deposited check) is for the office.
    const payments: Array<{
      id: string;
      invoiceId: string;
      paidAt: Date | null;
      method: string;
      status: string;
      amount: unknown;
      paymentGroupId: string | null;
      checkStatus: string | null;
    }> =
      invoiceIds.length === 0
        ? []
        : // EVERY live row on purpose (PAID, PENDING, DRAFT): a DRAFT or other non-tender row is FOREIGN and
          // refuses the void (isForeignPaymentRow), it is never skipped.
          // scan-ok: draft-payment-not-void — all non-VOID rows are read deliberately, see above.
          await tx.invoicePayment.findMany({
            where: { invoiceId: { in: invoiceIds }, status: { not: "VOID" } },
            select: {
              id: true,
              invoiceId: true,
              paidAt: true,
              method: true,
              status: true,
              amount: true,
              paymentGroupId: true,
              checkStatus: true,
            },
            orderBy: [{ invoiceId: "asc" }, { createdAt: "asc" }, { id: "asc" }],
          });
    if (payments.some((p) => isForeignPaymentRow(orderId, p, COUNTER_ORDER)))
      throw counterVoidForeignPayment();

    // 7. The window: the sale's createdAt on today's day in the tenant zone, read again here in the tx.
    const tz = await tenantTimeZone({
      getTenantId: () => this.prisma.getTenantId(),
      tenantConfig: tx.tenantConfig,
    });
    const allowed = voidWindowAllows(COUNTER_VOID_WINDOW, {
      saleCreatedAt: order.createdAt,
      nowTenantDay: tenantDayWindow(new Date(), tz),
      windowClosed: false, // the closed-window refusal is step 7b (409 COUNTER_SALE_DAY_CLOSED)
    });
    if (!allowed) throw counterVoidNotToday();

    const tender = payments.filter((p) => isCounterTenderRow(orderId, p, COUNTER_ORDER));
    // 7b. A closed day's totals never move (SA-750r3), evaluated under the shared close lock before any write: the sale's own
    // time (it counts as a sale of its day) and every tender payment this void reverses (money in, dated by paidAt).
    await counterPay.assertDatesOpen(
      tx,
      {
        tenantId: this.prisma.getTenantId()!,
        registerKey: registerKeyOfOrder(order)!,
        counterSale: true,
        orderId,
      },
      order.createdAt,
      ...tender.map((p) => p.paidAt),
    );

    // 8. Void the counter tender rows with the one payment-void writer (split legs each voided).
    // voidPaymentInTx queues an invoice.updated with the status the payment void leaves (SENT / OVERDUE). Every invoice
    // of this sale ends VOID in this same transaction, so that event would tell operators AND the customer room about a
    // state that never lasts: it is handed a queue that is never flushed. (The order's CANCELLED event, queued on
    // `after` below, is what the dashboards refresh on; the office invoice void emits no invoice event either.)
    const discardedInvoiceEvents = new AfterCommit();
    for (const p of tender)
      await this.invoices.voidPaymentInTx(
        tx,
        discardedInvoiceEvents,
        p.invoiceId,
        p.id,
        tz,
        {
          reason: "SALE_VOIDED",
          actor: paymentAuditActor(user, "COUNTER"),
        },
        "counter-void",
      );
    const handBack = handBackOf(tender);

    // 9. The void undoes the hand-over: a line that reads delivered with no DeliveryMutation row behind it goes back to
    // undelivered, so the cancel below restocks it in full (see delivered-stamp.ts). Order lock held (step 1).
    // SA-763r: the units still booked out for those lines (stock books max(qty, delivered), and an office cut can leave
    // qty below delivered) are read first, so the cancel's credit returns every one of them.
    const bookedFloor = await unevidencedDeliveredFloor(tx, orderId, order.routeRunStopId);
    await clearUnevidencedDelivered(tx, orderId, order.routeRunStopId);

    // 10. The office cancel's unwind (stock back, credits and wallet released, every live invoice VOID, lines
    // CANCELLED) from DELIVERED; its inner lock no longer sees a non-VOID tender (step 8 ran first).
    await this.orders.cancelOrderInTx(tx, order, {
      fromStatuses: [OrderStatus.DELIVERED],
      statusUpdateData: { status: OrderStatus.CANCELLED },
      carrier: null,
      user,
      notes: "CANCEL",
      bookedFloor,
      voidReason: reason, // the cashier's typed reason lands on the invoice.voided row (was dropped)
      skipDeliveryStateCheck: true, // SA-814h: step 9 above already undid the hand-over
    });

    // 11. The audit row, in the same tx: step 3's replay reads it back.
    await tx.auditLog.create({
      data: {
        tenantId: this.prisma.getTenantId(),
        userId: user.sub,
        impersonatedBy: user.impersonatedBy ?? null,
        action: AUDIT_ACTIONS.COUNTER_SALE_VOIDED,
        entityType: "Order",
        entityId: orderId,
        meta: { orderId, reason, handBack, actor: user.sub },
      },
    });
    after.defer(this.gateway).emitOrderStatusChanged(this.prisma.getTenantId(), {
      orderId,
      orderNumber: order.orderNumber ?? "",
      customerId: order.customerId,
      status: OrderStatus.CANCELLED,
      previousStatus: order.status,
    });
    return { voided: true, handBack };
  }
}

/** 404 COUNTER_SALE_NOT_FOUND (the by-key answer's code): no counter sale of this tenant has that id. */
const saleNotFound = () =>
  new NotFoundException({
    code: API_ERROR_CODES.COUNTER_SALE_NOT_FOUND,
    message: "No counter sale was found for this id",
  });

/** `retryStockTx` gives up with a 503 LOCK_UNAVAILABLE after its retries: nothing was written, the clerk retries. */
function isStockLockUnavailable(e: unknown): boolean {
  const body = (e as { getResponse?: () => unknown } | null)?.getResponse?.() as
    { code?: unknown } | undefined;
  return body?.code === API_ERROR_CODES.LOCK_UNAVAILABLE;
}
