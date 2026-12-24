import { ConflictException, HttpException, Injectable, OnModuleInit } from "@nestjs/common";
import { OrderStatus } from "@prisma/client";
import { requestAuditActor } from "../audit/request-actor";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { savedToDeliverLater } from "../orders/invoice-first-origin";
import { lockedOrderStatus } from "../orders/order-cancel-impact";
import { underKey } from "../orders/invoice-first-sale";
import { assertCancelDeliveryStateUnderLock } from "../orders/order-cancel-tx";
import type { OrdersService } from "../orders/orders.service";
import { InvoiceSaleVoider, voidCancelsSale, voidSale } from "./correction/void-sale";
import type { InvoicesService } from "./invoices.service";
import { releasePaymentRowInTx } from "./payment-row-writer";

/** `deleteInvoice`'s own transaction body. */
type DeleteBody<T> = (tx: any) => Promise<T>;

export interface SaleDeletePort {
  /** The transaction this delete runs in: Void sale's when it cancels a deliver-later sale, else one of its own. */
  transactionFor(
    id: string,
    user: JwtPayload,
  ): { tenantTransaction<T>(body: DeleteBody<T>): Promise<T> };
}

/** Nothing handed over yet. Void sale's rule alone also takes a delivered sale of charges only, which a delete must not. */
const OPEN: OrderStatus[] = [OrderStatus.PENDING, OrderStatus.CONFIRMED];
const HANDED_OVER = new Error("handed over");

/**
 * A draft whose payment rows are ALL live store credit: the credit goes back and each row is released, as Discard draft
 * does. With any other row (money, deposit, voided) nothing is touched and the delete refuses as ever.
 */
async function releaseStoreCredit(
  invoices: InvoicesService,
  tx: any,
  invoiceId: string,
  tenantId: string | null,
): Promise<void> {
  const rows = await tx.invoicePayment.findMany({ where: { invoiceId } });
  const other = (p: any) => p.method !== "CREDIT_NOTE" || p.status === "VOID" || !p.creditNoteId;
  if (rows.length === 0 || rows.some(other)) return;
  await invoices.releaseWalletPaymentsInTx(tx, invoiceId);
  for (const p of await tx.invoicePayment.findMany({ where: { invoiceId } }))
    await releasePaymentRowInTx(tx, p.tenantId ?? tenantId, requestAuditActor(), p);
}

/**
 * W-2883: deleting a deliver-later draft cancels its sale, as Void on it does (W-2860). It is Void sale's own transaction:
 * the delete body removes the row while it is still a DRAFT (every delete refusal unchanged), then the cancel returns the
 * goods and the credit. Both commit or neither does, under the sale's own key lock.
 */
@Injectable()
export class InvoiceSaleDeleter implements OnModuleInit, SaleDeletePort {
  constructor(private readonly sale: InvoiceSaleVoider) {}

  onModuleInit(): void {
    this.sale.invoices.attachSaleDeleter(this);
  }

  transactionFor(id: string, user: JwtPayload) {
    return {
      tenantTransaction: async <T>(body: DeleteBody<T>): Promise<T> => {
        const press = () => this.cancelWithDelete(id, user, body);
        // The order changed at that moment: press again ourselves, once, reading everything afresh.
        const done = await press().catch((e) => {
          if (e?.getResponse?.().code !== API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT) throw e;
          return press();
        });
        return done ? done.deleted : this.sale.prisma.tenantTransaction(body);
      },
    };
  }

  /** `null`: this delete cancels no sale (nothing was written), delete the invoice as ever. */
  private async cancelWithDelete<T>(id: string, user: JwtPayload, body: DeleteBody<T>) {
    const { prisma, featureConfig, orders, invoices, gateway } = this.sale;
    const db = prisma.forTenant();
    const read = () =>
      db.invoice.findUnique({ where: { id }, select: { id: true, orderId: true, status: true } });
    const inv = await read();
    if (inv?.status !== "DRAFT" || !inv.orderId) return null;
    if (!(await savedToDeliverLater(db, { id: inv.orderId }))) return null;
    const order = await db.order.findUnique({
      where: { id: inv.orderId },
      select: { idempotencyKey: true },
    });
    return underKey(prisma.getTenantId() ?? null, order?.idempotencyKey ?? undefined, async () => {
      const now = await read(); // again, in the sale's turn
      if (!now || !(await voidCancelsSale(this.sale, now))) return null;
      let deleted!: T;
      let shown: ReturnType<typeof invoices.findOne> | undefined; // read once: the row is gone afterwards
      const deps = {
        prisma,
        featureConfig,
        gateway,
        invoices: { findOne: () => (shown ??= invoices.findOne(id, user)) },
        orders: Object.assign(Object.create(orders) as typeof orders, {
          async cancelOrderInTx(...args: Parameters<OrdersService["cancelOrderInTx"]>) {
            const [tx, { id: orderId }] = args;
            // Under the Order lock: the order page marks Delivered without the sale's key. Nothing is written yet.
            const status = await lockedOrderStatus(tx, orderId);
            if (!OPEN.includes(status)) throw HANDED_OVER;
            // A delivered sale stepped back keeps its delivered units, which the cancel refuses.
            await assertCancelDeliveryStateUnderLock(tx, { id: orderId, status }).catch((e) => {
              throw e instanceof ConflictException ? HANDED_OVER : e;
            });
            await releaseStoreCredit(invoices, tx, id, prisma.getTenantId());
            deleted = await body(tx);
            return orders.cancelOrderInTx(...args);
          },
        }),
      };
      try {
        await voidSale(deps, id, {}, user, undefined, true);
      } catch (e) {
        if (e === HANDED_OVER) return null;
        if (!(e instanceof HttpException) || e.getStatus() >= 500) throw e;
        // A till (pickup) sale asks VOID_SALE: without it the delete is still theirs, as before (never a new refusal).
        if (e.getStatus() === 403) return null;
        const still = await read();
        if (!still || (await voidCancelsSale(this.sale, still))) throw e; // nothing was written
        return null; // Void sale no longer takes it: delete the invoice alone
      }
      return { deleted };
    });
  }
}
