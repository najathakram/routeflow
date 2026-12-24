import { HttpException, Injectable, OnModuleInit } from "@nestjs/common";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { AfterCommit } from "../common/after-commit";
import { savedToDeliverLater } from "../orders/invoice-first-origin";
import { underKey } from "../orders/invoice-first-sale";
import { InvoiceSaleVoider, voidCancelsSale, voidSale } from "./correction/void-sale";

/** `deleteInvoice`'s own transaction body. */
export type InvoiceDeleteRun<T> = (tx: any, after: AfterCommit) => Promise<T>;

export interface SaleDeletePort {
  /** `null`: this delete cancels no sale, delete the invoice as ever. */
  deleteCancellingSale<T>(
    id: string,
    user: JwtPayload,
    run: InvoiceDeleteRun<T>,
  ): Promise<T | null>;
}

/**
 * W-2883: deleting a deliver-later draft cancels its sale, as Void on it does (W-2860). It is Void sale's own transaction:
 * `run` deletes the row while it is still a DRAFT (every delete refusal unchanged), then the cancel returns the goods and
 * the credit. Both commit or neither does, under the sale's own key lock.
 */
@Injectable()
export class InvoiceSaleDeleter implements OnModuleInit, SaleDeletePort {
  constructor(private readonly sale: InvoiceSaleVoider) {}

  onModuleInit(): void {
    this.sale.invoices.attachSaleDeleter(this);
  }

  async deleteCancellingSale<T>(id: string, user: JwtPayload, run: InvoiceDeleteRun<T>) {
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
      const after = new AfterCommit();
      let deleted!: T;
      let shown: ReturnType<typeof invoices.findOne> | undefined; // read once: the row is gone afterwards
      const deps = {
        prisma,
        featureConfig,
        gateway,
        invoices: { findOne: () => (shown ??= invoices.findOne(id, user)) },
        orders: Object.assign(Object.create(orders) as typeof orders, {
          cancelOrderInTx: async (...args: Parameters<typeof orders.cancelOrderInTx>) => {
            after.reset();
            deleted = await run(args[0], after);
            return orders.cancelOrderInTx(...args);
          },
        }),
      };
      try {
        await voidSale(deps, id, {}, user, undefined, true);
      } catch (e) {
        if (!(e instanceof HttpException) || e.getStatus() >= 500) throw e;
        const still = await read();
        if (!still || (await voidCancelsSale(this.sale, still))) throw e; // nothing was written
        return null; // Void sale no longer takes it: delete the invoice alone
      }
      after.flush();
      return deleted;
    });
  }
}
