import { ConflictException, HttpException, Logger } from "@nestjs/common";
import { InvoiceStatus, OrderStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { AUDIT_ACTIONS } from "../../audit/audit-actions.constant";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import type { CustomersService } from "../../customers/customers.service";
import { hasDeliveryEvidence, markSaleDelivered } from "../../orders/delivered-stamp";
import { restateLineEvidence } from "../../orders/delivered-line-correction";
import { readInvoiceLed } from "../../orders/delivered-line-facts";
import { underKey } from "../../orders/invoice-first-sale";
import { judgeUnlessDraft, reopenTarget } from "../../orders/offline/reopen-target";
import * as rGate from "../../orders/order-restriction-gate";
import type { OrdersService } from "../../orders/orders.service";
import type { PrismaService } from "../../prisma/prisma.service";
import { counterPay } from "../counter-payment-guard";
import { deliveredBasisByLine } from "../delivered-basis-by-line";
import type { UnvoidInvoiceDto } from "../dto/unvoid-invoice.dto";
import { confirmedBalance } from "../invoice-balance-classify";
import type { InvoiceLedConfig } from "../invoice-led";
import * as iGate from "../invoice-restriction-gate";
import * as uGate from "../invoice-unvoid-gate";
import type { InvoicesService } from "../invoices.service";
import { recorderOf } from "../payment-row-writer";
import { CLAIM_ITEMS, CLAIM_LINE_QUERY, planInvoicedQtyAdjustment } from "../unvoid-billing-claim";
import { UNVOID_REFUSAL_COPY } from "../unvoid-billing-refusal";
import { assertNoNetWriteOff } from "../written-off-rule";

const logger = new Logger("RestoreSale");

/** The sale can be brought back whole: it was voided with Void sale, or the business is invoice-led today. */
const newestMeta = async (db: any, action: string, entityId: string) =>
  (
    await db.auditLog.findFirst({
      where: { action, entityId },
      orderBy: { createdAt: "desc" },
      select: { meta: true },
    })
  )?.meta as any;

/** A voided sale: its order was cancelled with it, or an earlier Unvoid stopped after opening it again. */
export async function restoreOffered(
  featureConfig: InvoiceLedConfig | undefined,
  db: any,
  tenantId: string,
  orderId: string,
): Promise<boolean> {
  const order = await db.order.findUnique({ where: { id: orderId }, select: { status: true } });
  const open = order?.status === OrderStatus.PENDING || order?.status === OrderStatus.DRAFT;
  if (order?.status !== OrderStatus.CANCELLED && !open) return false;
  const cancelled = await newestMeta(db, AUDIT_ACTIONS.ORDER_CANCELLED, orderId);
  if (open && !cancelled) return false;
  return !!cancelled?.voidSale || readInvoiceLed({ featureConfig }, db, tenantId);
}

/** The credit the void's take-back made from this invoice's payments (each payment was lowered to 0.00). */
async function takenBackCredits(
  db: any,
  invoiceId: string,
): Promise<Array<{ id: string; amount: unknown; balance: unknown }>> {
  const emptied = await db.invoicePayment.findMany({
    where: { invoiceId, amount: 0 },
    select: { id: true },
  });
  if (emptied.length === 0) return [];
  return db.advancePayment.findMany({
    where: { sourcePaymentId: { in: emptied.map((p: { id: string }) => p.id) } },
    select: { id: true, amount: true, balance: true },
  });
}

const balanceOf = (credits: ReadonlyArray<{ balance: unknown }>) =>
  roundMoney(credits.reduce((s, c) => s + Number(c.balance), 0));

/** What the Unvoid box says first, where the invoice will come back as a draft; undefined = it comes back issued. */
export async function restoreAsDraft(db: any, orderId: string, invoiceId: string) {
  const order = await newestMeta(db, AUDIT_ACTIONS.ORDER_CANCELLED, orderId);
  const before = (await newestMeta(db, "invoice.voided", invoiceId))?.before;
  const undelivered = order?.fromStatus !== OrderStatus.DELIVERED;
  if (!undelivered && before && before.status !== InvoiceStatus.DRAFT) return undefined;
  return { undelivered, credit: balanceOf(await takenBackCredits(db, invoiceId)) };
}

export interface RestoreSaleDeps {
  prisma: PrismaService;
  featureConfig?: InvoiceLedConfig;
  orders: OrdersService;
  invoices: InvoicesService;
  customers: Pick<CustomersService, "applyAdvancePaymentToInvoice">;
}

/**
 * W-2697: undo a Void sale with one press: Reopen order, Unvoid, Mark delivered, Send and apply the credit, each the
 * function a person would run, each its own transaction and skipped when already done. Nothing is rolled back: a stop
 * after the reopen leaves a state the pages can finish (`leftAsDraft`).
 */
export function restoreSale(
  deps: RestoreSaleDeps,
  id: string,
  dto: UnvoidInvoiceDto,
  user: JwtPayload,
) {
  return underKey(deps.prisma.getTenantId() ?? null, id, () => restore(deps, id, dto, user));
}

async function restore(deps: RestoreSaleDeps, id: string, dto: UnvoidInvoiceDto, user: JwtPayload) {
  const { prisma, orders, invoices, featureConfig } = deps;
  const db = prisma.forTenant();
  const tenantId = prisma.getTenantId() as string;
  await counterPay.voidScope(prisma, id, user); // a till sale asks the void-sale right, as Void sale does
  const inv = (await invoices.findOne(id, user)) as Record<string, any>;
  if (inv.status !== InvoiceStatus.VOID)
    return inv.status === InvoiceStatus.DRAFT && inv.orderId ? { ...inv, leftAsDraft: true } : inv;
  const orderId: string | null = inv.orderId;
  if (!orderId || !(await restoreOffered(featureConfig, db, tenantId, orderId)))
    return invoices.unvoidInvoice(id, user, dto);
  const order = await db.order.findUnique({
    where: { id: orderId },
    select: { status: true, deliveredAt: true },
  });
  // W-2697: every question and every refusal comes BEFORE the first write.
  await uGate.assertUnvoidCustomerParity(
    db,
    { customerId: inv.customerId, orderId },
    inv.customerId,
  );
  const ack = await assertRestorable(deps, { id, ...inv } as VoidedInvoice, dto, user);

  const wasOrder = (await newestMeta(db, AUDIT_ACTIONS.ORDER_CANCELLED, orderId))?.fromStatus;
  const wasInvoice = (await newestMeta(db, "invoice.voided", id))?.before;

  if (order?.status === OrderStatus.CANCELLED) await orders.reopenOrder(orderId, user, dto, true);
  const { amendedPeriod } = (await invoices.unvoidInvoice(id, user, { ...dto, ...ack })) as {
    amendedPeriod?: unknown;
  };

  // Read before the send: an automatic apply there is not "already used".
  const credits = await takenBackCredits(db, id);
  const creditUsed = roundMoney(
    credits.reduce((s, c) => s + Number(c.amount) - Number(c.balance), 0),
  );

  let leftAsDraft = true;
  try {
    if (wasOrder === OrderStatus.DELIVERED) {
      await raiseCameBackRecords(prisma, orderId, id);
      await markSaleDelivered(
        prisma,
        orderId,
        order?.deliveredAt ?? new Date(),
        OrderStatus.PENDING,
      );
      if (wasInvoice && wasInvoice.status !== InvoiceStatus.DRAFT) {
        await invoices.send(id, { suppressNotify: true }); // the customer already has this invoice
        leftAsDraft = false;
        await applyCredits(deps, id, inv.customerId, credits, user);
      }
    }
  } catch (e) {
    // The invoice is restored already: answer with what is open, never "it failed".
    logger.warn(`restore of invoice ${id} stopped: ${(e as Error).message}`);
  }

  const after = (await invoices.findOne(id, user)) as Record<string, any>;
  return {
    ...after,
    amendedPeriod,
    ...(leftAsDraft
      ? {
          leftAsDraft,
          undelivered: after.order?.status !== OrderStatus.DELIVERED,
          creditHeld: balanceOf(credits),
        }
      : {}),
    ...(!leftAsDraft && creditUsed > 0
      ? { creditUsed, creditShort: confirmedBalance(after.total, after.payments) }
      : {}),
  };
}

type VoidedInvoice = {
  id: string;
  invoiceNumber: string | null;
  customerId: string;
  orderId: string;
};

/**
 * Everything the reopen and the unvoid would ask or refuse, asked here with nothing written. Returns the answer for the
 * invoice's own lines: the person's ONE reason per product, so the order's question covers the invoice too.
 */
async function assertRestorable(
  deps: RestoreSaleDeps,
  inv: VoidedInvoice,
  dto: UnvoidInvoiceDto,
  user: JwtPayload,
): Promise<iGate.Ack> {
  const { prisma, orders } = deps;
  const db = prisma.forTenant();
  const order = await db.order.findUnique({
    where: { id: inv.orderId },
    include: { lineItems: true },
  });
  const cancelled = order!.status === OrderStatus.CANCELLED;

  await assertNoNetWriteOff(db, inv.id, inv.invoiceNumber);
  const lines = await db.orderItem.findMany({
    where: { orderId: inv.orderId },
    ...CLAIM_LINE_QUERY,
  });
  const plan = planInvoicedQtyAdjustment(
    await db.invoiceItem.findMany({ where: { invoiceId: inv.id }, select: CLAIM_ITEMS }),
    // the reopen brings every cancelled line back
    cancelled
      ? lines.map((l) => ({ ...l, status: l.status === "CANCELLED" ? "PENDING" : l.status }))
      : lines,
    1,
  );
  if ("refusal" in plan)
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_BILLING_CHANGED,
      reason: plan.refusal,
      message: UNVOID_REFUSAL_COPY[plan.refusal],
    });

  // Private on OrdersService (at its size ceiling); the same calls its own reopen makes.
  const restrictions = orders["sellingRestrictions"];
  if (cancelled) {
    const tenant = rGate.tenantId(prisma, user, order!.tenantId);
    await judgeUnlessDraft(await reopenTarget(db, inv.orderId), () =>
      restrictions.assertLinesSellable({
        ...rGate.whole({
          tenant,
          order: order!,
          user,
          lines: order!.lineItems,
          dto,
          allLive: true,
        }),
        channel: "STAFF",
      }),
    );
  }

  const judge = async (ack: iGate.Ack) => {
    const gate = await uGate.unvoidParams(prisma, inv, user, ack);
    await restrictions.assertLinesSellable({ ...gate.params, channel: "STAFF" });
    return ack;
  };
  try {
    return await judge(dto);
  } catch (e) {
    const asked = e instanceof ConflictException ? (e.getResponse() as any) : undefined;
    if (asked?.code !== API_ERROR_CODES.RESTRICTION_WARNING) throw e;
    const reasons = new Map(
      order!.lineItems.map((li) => [
        li.productId,
        dto.restrictionOverrides?.find((o) => o.lineKey === `l:${li.id}`)?.reason,
      ]),
    );
    const overrides = (asked.lines as Array<{ lineKey: string; productId: string }>).map((l) => ({
      lineKey: l.lineKey,
      reason: reasons.get(l.productId),
    }));
    if (overrides.some((o) => !o.reason)) throw e; // no answer for it yet: asked now, still first
    return judge({
      warningHash: asked.warningHash,
      restrictionOverrides: overrides as NonNullable<iGate.Ack>["restrictionOverrides"],
    });
  }
}

async function raiseCameBackRecords(prisma: PrismaService, orderId: string, invoiceId: string) {
  await prisma.tenantTransaction(async (tx) => {
    const items = await tx.invoiceItem.findMany({
      where: { invoiceId, orderItemId: { not: null } },
      select: { orderItemId: true, qty: true },
    });
    const billed = new Map<string, number>();
    for (const i of items)
      billed.set(i.orderItemId!, (billed.get(i.orderItemId!) ?? 0) + Number(i.qty));
    const zeroed = await tx.orderItem.findMany({
      where: { orderId, id: { in: [...billed.keys()] }, deliveredQty: 0, productId: { not: null } },
      select: { id: true, productId: true, tenantId: true },
    });
    const basis = await deliveredBasisByLine(tx, orderId);
    for (const li of zeroed) {
      if (!hasDeliveryEvidence(basis, li.id)) continue; // never recorded: the delivered stamp fills it
      const qty = billed.get(li.id)! - (basis.byLineId.get(li.id) ?? 0);
      if (qty <= 0) continue;
      await restateLineEvidence(
        tx,
        { orderId, tenantId: li.tenantId, evidence: [] },
        li,
        qty, // no office sum is passed, so this writes ONE office row of the missing quantity
        "OFFICE",
      );
      await tx.orderItem.update({
        where: { id: li.id },
        data: { deliveredQty: billed.get(li.id)! },
      });
    }
  });
}

/** Each credit's remainder back on the invoice, never more than is due. A refusal leaves it as customer credit. */
async function applyCredits(
  deps: RestoreSaleDeps,
  invoiceId: string,
  customerId: string,
  credits: ReadonlyArray<{ id: string }>,
  user: JwtPayload,
) {
  for (const c of credits) {
    try {
      await deps.customers.applyAdvancePaymentToInvoice(
        c.id,
        { invoiceId },
        customerId,
        recorderOf(user, "STAFF"),
      );
    } catch (e) {
      // spent, or nothing left to pay: the rest stays customer credit
      if (!(e instanceof HttpException) || e.getStatus() >= 500) throw e;
    }
  }
}
