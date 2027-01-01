import { BadRequestException, ConflictException } from "@nestjs/common";
import { InvoiceStatus, OrderStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { SaleRestored, UnvoidInvoiceResult } from "@routeflow/types";
import { AUDIT_ACTIONS } from "../../audit/audit-actions.constant";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { markSaleDelivered } from "../../orders/delivered-stamp";
import type { AskRestore } from "../../orders/order-reopen-claim";
import { writeStatusIfUnchanged } from "../../orders/order-status-claim";
import type { OrdersService } from "../../orders/orders.service";
import type { PrismaService } from "../../prisma/prisma.service";
import { lockReturnCustomersOf } from "../../returns/return-customer-lock";
import { counterPay } from "../counter-payment-guard";
import type { UnvoidInvoiceDto } from "../dto/unvoid-invoice.dto";
import { lockInvoiceRow } from "../invoice-send-guard";
import type { InTx, UnvoidAck } from "../invoice-unvoid-gate";
import { UNVOID_REFUSAL_COPY, UNVOID_REFUSAL_REASONS } from "../unvoid-billing-refusal";
import type { InvoicesService } from "../invoices.service";
import type { VoidSaleRecord } from "./void-sale-record";

type VoidedSale = { fromStatus: OrderStatus; voidSale: VoidSaleRecord };

type Writes = (tx: any) => Promise<UnvoidInvoiceResult>;
/** The unvoid asks its questions and hands over its writes, to run in the reopen's transaction. */
const keep = (async (writes: unknown) => writes) as unknown as InTx;

/** The void's record, when that void is the last thing that happened to the order: a cancelled order takes no edit. */
async function readVoidedSale(tx: any, orderId: string, invoiceId: string) {
  const rows: Array<{ meta: Partial<VoidedSale> | null }> = await tx.auditLog.findMany({
    where: {
      entityType: "Order",
      entityId: orderId,
      action: { in: [AUDIT_ACTIONS.ORDER_CANCELLED, AUDIT_ACTIONS.ORDER_REOPENED] },
    },
    orderBy: { createdAt: "desc" },
    select: { meta: true },
  });
  const ours = (r?: (typeof rows)[number]) => r?.meta?.voidSale?.invoice?.id === invoiceId;
  if (ours(rows[0])) return { order: "as-was", was: rows[0].meta as VoidedSale } as const;
  return { order: rows.some(ours) ? "changed" : "no-record", was: undefined } as const;
}

/** The order as the void found it. Runs after the reopen took the stock: a count written first would take none. */
async function putBack(tx: any, orderId: string, { fromStatus, voidSale }: VoidedSale) {
  for (const row of voidSale.officeRows)
    await tx.deliveryMutation.updateMany({
      where: { id: row.id, orderId },
      data: { quantityDelivered: row.quantity },
    });
  if (fromStatus === OrderStatus.DELIVERED) {
    const { deliveredAt } = await tx.order.findUnique({
      where: { id: orderId },
      select: { deliveredAt: true },
    });
    const counts = new Map(voidSale.lines.map((l) => [l.id, l.deliveredQty]));
    const inThisTx = { tenantTransaction: (fn: (t: any) => Promise<any>) => fn(tx) };
    const at = deliveredAt ?? new Date();
    await markSaleDelivered(inThisTx, orderId, at, OrderStatus.PENDING, undefined, counts);
  } else if (fromStatus !== OrderStatus.PENDING && fromStatus !== OrderStatus.DRAFT)
    await writeStatusIfUnchanged(tx, orderId, OrderStatus.PENDING, { status: fromStatus });
}

/** What was on the invoice and stays the customer's: the payments the void made credit, and any other credit used. */
async function creditOf(tx: any, invoiceId: string, record?: VoidSaleRecord) {
  const emptied: Array<{ id: string }> =
    record?.payments ??
    (await tx.invoicePayment.findMany({ where: { invoiceId, amount: 0 }, select: { id: true } }));
  const made: Array<{ id: string; amount: unknown; balance: unknown }> =
    await tx.advancePayment.findMany({
      where: { sourcePaymentId: { in: emptied.map((p) => p.id) } },
      select: { id: true, amount: true, balance: true },
    });
  const own = new Set(made.map((c) => c.id));
  const used = (record?.payments ?? []).filter(
    (p) => p.creditNoteId || (p.advancePaymentId && !own.has(p.advancePaymentId)),
  );
  const chosen = (record?.orderCredits ?? []).filter(
    (c) => !used.some((p) => p.creditNoteId === c.creditNoteId),
  );
  const sum = (of: unknown[]) => roundMoney(of.reduce<number>((s, a) => s + Number(a ?? 0), 0));
  return {
    creditMade: sum(made.map((c) => c.amount)),
    creditLeft: sum(made.map((c) => c.balance)),
    otherCredit: sum([...used, ...chosen].map((c) => c.amount)),
  };
}

/** The order's question covers the invoice's same lines: the person's one reason per product answers both. */
async function askedOnce<T>(
  ack: UnvoidAck,
  lines: ReadonlyArray<{ id: string; productId: string | null }>,
  ask: (ack: UnvoidAck) => Promise<T>,
): Promise<T> {
  try {
    return await ask(ack);
  } catch (e) {
    const asked = e instanceof ConflictException ? (e.getResponse() as any) : undefined;
    if (asked?.code !== API_ERROR_CODES.RESTRICTION_WARNING) throw e;
    const reasonOf = (productId: string) => {
      const keys = lines.filter((l) => l.productId === productId).map((l) => `l:${l.id}`);
      return ack.restrictionOverrides?.find((o) => keys.includes(o.lineKey))?.reason;
    };
    const restrictionOverrides = (
      asked.lines as Array<{ lineKey: string; productId: string }>
    ).flatMap(({ lineKey, productId }) => {
      const reason = reasonOf(productId);
      return reason ? [{ lineKey, reason }] : [];
    });
    if (restrictionOverrides.length < asked.lines.length) throw e; // not answered yet: asked now, nothing written
    return ask({ ...ack, warningHash: asked.warningHash, restrictionOverrides });
  }
}

/**
 * W-3626: Unvoid on an invoice whose order was cancelled with it. Every question first, then ONE transaction, the order
 * reopen's: customer, order and invoice locked, the order reopened (its stock taken again), the invoice unvoided, then the
 * delivered counts and the status the void recorded. The invoice comes back as a draft; the money stays customer credit.
 */
export async function restoreSale(
  deps: {
    prisma: PrismaService;
    orders: Pick<OrdersService, "reopenOrder">;
    invoices: Pick<InvoicesService, "findOne" | "unvoidInvoice">;
  },
  id: string,
  dto: UnvoidInvoiceDto,
  user: JwtPayload,
) {
  const { prisma, orders, invoices } = deps;
  const db = prisma.forTenant();
  const inv = await invoices.findOne(id, user); // 404 when missing
  if (inv.status !== InvoiceStatus.VOID) return inv; // pressed twice: it is back already
  const orderId = inv.orderId;
  const order =
    orderId &&
    (await db.order.findUnique({
      where: { id: orderId },
      select: { status: true, lineItems: { select: { id: true, productId: true } } },
    }));
  if (!orderId || !order || order.status !== OrderStatus.CANCELLED)
    return invoices.unvoidInvoice(id, user, dto);
  await counterPay.voidScope(prisma, id, user); // a till sale asks the right its void asks

  let found: Awaited<ReturnType<typeof readVoidedSale>>;
  let out: UnvoidInvoiceResult = {};
  const ask: AskRestore = async () => {
    const unvoid = await askedOnce(
      dto,
      order.lineItems,
      (ack) => invoices.unvoidInvoice(id, user, ack, keep) as unknown as Promise<Writes>,
    );
    return {
      before: async (tx) => {
        await lockReturnCustomersOf(tx, [orderId]);
        await lockInvoiceRow(tx, id, orderId);
        found = await readVoidedSale(tx, orderId, id);
        return found.was && { id: { in: found.was.voidSale.lines.map((l) => l.id) } };
      },
      after: async (tx) => {
        const { amendedPeriod, invoicesRestated } = await unvoid(tx);
        if (found.was) await putBack(tx, orderId, found.was);
        const saleRestored: SaleRestored = {
          order: found.order,
          delivered: found.was?.fromStatus === OrderStatus.DELIVERED,
          ...(await creditOf(tx, id, found.was?.voidSale)),
        };
        out = { amendedPeriod, invoicesRestated, saleRestored };
      },
    };
  };
  try {
    await orders.reopenOrder(orderId, user, dto, ask);
  } catch (e) {
    const now = await invoices.findOne(id, user);
    if (now.status !== InvoiceStatus.VOID) return now; // the other press brought it back first
    if (!(e instanceof BadRequestException) || (e.getResponse() as any).code) throw e;
    // The reopen's own refusal has no code: a paid invoice still bills this order.
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_BILLING_CHANGED,
      reason: UNVOID_REFUSAL_REASONS.OTHER_INVOICE,
      message: UNVOID_REFUSAL_COPY.OTHER_INVOICE,
    });
  }
  return { ...(await invoices.findOne(id, user)), ...out };
}
