import { BadRequestException, ConflictException } from "@nestjs/common";
import { InvoiceStatus, OrderStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { RestrictionWarningError, SaleRestored, UnvoidInvoiceResult } from "@routeflow/types";
import { AUDIT_ACTIONS } from "../../audit/audit-actions.constant";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { advanceRemaining, creditNoteRemaining } from "../../customers/available-credit";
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
import { takenByVoid, voidedMoneyOf } from "../unvoided-money";
import type { VoidSaleRecord } from "./void-sale-record";

type VoidedSale = { fromStatus: OrderStatus; voidSale: VoidSaleRecord };

type Writes = (tx: any, taken: Record<string, number>) => Promise<UnvoidInvoiceResult>;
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
    const { deliveredAt } = await tx.order.findUnique({ where: { id: orderId } });
    const counts = new Map(voidSale.lines.map((l) => [l.id, l.deliveredQty]));
    const inThisTx = { tenantTransaction: (fn: (t: any) => Promise<any>) => fn(tx) };
    const at = deliveredAt ?? new Date();
    await markSaleDelivered(inThisTx, orderId, at, OrderStatus.PENDING, undefined, counts);
  } else if (fromStatus !== OrderStatus.PENDING && fromStatus !== OrderStatus.DRAFT)
    await writeStatusIfUnchanged(tx, orderId, OrderStatus.PENDING, { status: fromStatus });
}

const sum = (of: unknown[]) => roundMoney(of.reduce<number>((s, a) => s + Number(a ?? 0), 0));

/** What was on the invoice and stays the customer's: the payments the void made credit, and other credit used, if free now. */
async function creditOf(tx: any, inv: { id: string; customerId: string }, record?: VoidSaleRecord) {
  const emptied: Array<{ id: string }> =
    record?.payments ??
    (await tx.invoicePayment.findMany({ where: { invoiceId: inv.id, amount: 0 } }));
  const made: any[] = await tx.advancePayment.findMany({
    where: { sourcePaymentId: { in: emptied.map((p) => p.id) } },
  });
  const used = new Map<string, number>();
  for (const p of record?.payments ?? []) {
    const key = p.creditNoteId ?? p.advancePaymentId;
    if (key && !made.some((c) => c.id === key)) used.set(key, (used.get(key) ?? 0) + p.amount);
  }
  for (const c of record?.orderCredits ?? [])
    if (!used.has(c.creditNoteId)) used.set(c.creditNoteId, c.amount ?? 0);
  const where = { customerId: inv.customerId, id: { in: [...used.keys()] } };
  const memos: any[] = await tx.creditNote.findMany({ where });
  const older: any[] = await tx.advancePayment.findMany({ where });
  const left = (c: any) =>
    "balance" in c ? advanceRemaining(c) : creditNoteRemaining(c, new Date());
  return {
    creditMade: sum(made.map((c) => c.amount)),
    creditLeft: sum(made.map((c) => c.balance)),
    otherCredit: sum([...memos, ...older].map((c) => Math.min(used.get(c.id)!, left(c)))),
  };
}

const questionOf = (e: any): RestrictionWarningError | undefined =>
  e?.response?.code === API_ERROR_CODES.RESTRICTION_WARNING ? e.response : undefined;

/** The order and the invoice ask about the same goods: the person's one reason per product answers both. */
async function askedOnce<T>(
  ack: UnvoidAck,
  lines: ReadonlyArray<{ id: string; productId: string | null }>,
  ask: (ack: UnvoidAck) => Promise<T>,
): Promise<T> {
  try {
    return await ask(ack);
  } catch (e) {
    const asked = questionOf(e);
    if (!asked) throw e;
    const productOf = new Map(lines.map((l) => [`l:${l.id}`, l.productId]));
    const said = new Map(
      ack.restrictionOverrides?.map((o) => [productOf.get(o.lineKey), o.reason]),
    );
    const restrictionOverrides = asked.lines.map((l) => ({
      lineKey: l.lineKey,
      reason: said.get(l.productId)!,
    }));
    if (restrictionOverrides.some((o) => !o.reason)) throw e; // not answered yet: asked now, nothing written
    return ask({ ...ack, warningHash: asked.warningHash, restrictionOverrides });
  }
}

/**
 * W-3626: Unvoid on an invoice whose order was cancelled with it. Every question first, then ONE transaction, the order
 * reopen's: customer, order and invoice locked, the order reopened (its stock taken again), the invoice unvoided, then the
 * delivered counts and the status the void recorded. The invoice comes back as a draft; its money goes back at the Send.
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

  const lines = [...order.lineItems, ...inv.items];
  let found: Awaited<ReturnType<typeof readVoidedSale>>;
  let out: UnvoidInvoiceResult = {};
  let held: RestrictionWarningError | undefined; // the invoice's own question, asked together with the order's
  const ask: AskRestore = async () => {
    const { was } = await readVoidedSale(db, orderId, id);
    const unvoid = await askedOnce(
      dto,
      lines,
      (ack) => invoices.unvoidInvoice(id, user, ack, keep) as unknown as Promise<Writes>,
    ).catch((e) => {
      held = questionOf(e);
      if (!held) throw e;
      return undefined as never;
    });
    return {
      lines: was?.voidSale.lines.map((l) => l.id),
      before: async (tx) => {
        if (held) throw new ConflictException(held);
        await lockReturnCustomersOf(tx, [orderId]);
        await lockInvoiceRow(tx, id, orderId);
        found = await readVoidedSale(tx, orderId, id);
        return found.was && { id: { in: found.was.voidSale.lines.map((l) => l.id) } };
      },
      after: async (tx) => {
        const taken = takenByVoid(found.was?.voidSale);
        const { amendedPeriod, invoicesRestated, credit } = await unvoid(tx, taken);
        if (found.was) await putBack(tx, orderId, found.was);
        const saleRestored: SaleRestored = {
          order: found.order,
          delivered: found.was?.fromStatus === OrderStatus.DELIVERED,
          ...(await creditOf(tx, inv, found.was?.voidSale)),
          taken: sum(Object.values(taken)),
          goesBack: sum((await voidedMoneyOf(tx, id)).map((c) => c.balance)),
        };
        out = { amendedPeriod, invoicesRestated, credit, saleRestored };
      },
    };
  };
  try {
    await askedOnce(dto, lines, (ack) =>
      orders.reopenOrder(orderId, user, ack, ask).catch((e) => {
        const asked = questionOf(e);
        const seen = asked?.lines.map((l) => l.productId);
        if (held) asked?.lines.push(...held.lines.filter((l) => !seen?.includes(l.productId)));
        throw e;
      }),
    );
  } catch (e) {
    const now = await invoices.findOne(id, user);
    if (now.status !== InvoiceStatus.VOID) return now; // the other press brought it back first
    const since = await db.order.findUnique({ where: { id: orderId }, select: { status: true } });
    if (since?.status !== OrderStatus.CANCELLED) return restoreSale(deps, id, dto, user); // reopened by hand meanwhile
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
