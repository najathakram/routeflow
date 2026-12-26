import { ConflictException, HttpException, Logger } from "@nestjs/common";
import { InvoiceStatus, OrderStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { AUDIT_ACTIONS } from "../../audit/audit-actions.constant";
import { auditActorOf } from "../../audit/request-actor";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import type { CustomersService } from "../../customers/customers.service";
import type { CommissionEngineService } from "../../sales-agents/commission-engine.service";
import { hasDeliveryEvidence, markSaleDelivered } from "../../orders/delivered-stamp";
import { restateLineEvidence } from "../../orders/delivered-line-correction";
import { tenantTimeZone } from "../../common/tenant-time-zone";
import { lockOrderRow } from "../../credit-notes/credit-note-locks";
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
import { statusFromPayments } from "../invoice-status";
import { auditInvoiceMarkedSent } from "../invoice-audit";
import * as du from "../invoice-display-unit";
import * as iGate from "../invoice-restriction-gate";
import * as uGate from "../invoice-unvoid-gate";
import type { InvoicesService } from "../invoices.service";
import { recorderOf } from "../payment-row-writer";
import { CLAIM_ITEMS, CLAIM_LINE_QUERY, planInvoicedQtyAdjustment } from "../unvoid-billing-claim";
import { UNVOID_REFUSAL_COPY } from "../unvoid-billing-refusal";
import { assertNoNetWriteOff } from "../written-off-rule";

const logger = new Logger("RestoreSale");

const newestMeta = async (db: any, action: string, entityId: string) =>
  (
    await db.auditLog.findFirst({
      where: { action, entityId },
      orderBy: { createdAt: "desc" },
      select: { meta: true },
    })
  )?.meta as any;

/** What makes a line the line that was billed. */
const SOLD_AS = ["qty", "unitPrice", "productId", "unitLabel", "unitsPerBox", "boxes"] as const;
type SoldKey = (typeof SOLD_AS)[number];

/** Everything one restore follows; kept on its start row, so a resume reads the same figures. */
interface Plan {
  invoiceId: string;
  voidRowId: string | null;
  /** Credit memo money the void took off; it is not put back, the screen says the amount. */
  memos?: Plan["payments"];
  /** Older customer credit used on the invoice: it stays the customer's, and the screen says the amount. */
  older?: Plan["payments"];
  total?: number;
  /** Nothing can have happened to the order since this invoice's void, so there is nothing to compare. */
  fromStatus?: string;
  invoice: { status?: string; sentAt?: Date | string | null; paidAt?: Date | string | null };
  lines: Array<{ id: string; deliveredQty: number } & Partial<Record<SoldKey, unknown>>>;
  payments: Array<{ creditId: string; amount: number }>;
  orderCredits?: Array<{ creditNoteId: string; amount: number | null }>;
  officeRows?: Array<{ id: string; orderItemId: string; quantity: number }>;
  /** false: voided before the void kept a record, so these are today's sources, not what was. */
  exact: boolean;
}

/**
 * This invoice's void record: the newest cancel row that carries one for it (never just the newest cancel), unless a
 * restore has finished since: that record is used up.
 */
async function voidRowOf(db: any, orderId: string, invoiceId: string) {
  const rows: Array<{ id: string; action: string; meta: any }> = await db.auditLog.findMany({
    where: {
      action: { in: [AUDIT_ACTIONS.ORDER_CANCELLED, AUDIT_ACTIONS.SALE_RESTORED] },
      entityId: orderId,
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, action: true, meta: true },
  });
  const idOf = (r: (typeof rows)[number]) =>
    r.action === AUDIT_ACTIONS.SALE_RESTORED ? r.meta?.invoiceId : r.meta?.voidSale?.invoice?.id;
  const row = rows.find((r) => idOf(r) === invoiceId);
  return row?.action === AUDIT_ACTIONS.ORDER_CANCELLED ? row : undefined;
}

/** A restore that began and has no closing row, unless a newer void replaced it. */
async function openRestore(db: any, orderId: string, invoiceId: string): Promise<Plan | null> {
  const rows: Array<{ action: string; meta: any }> = await db.auditLog.findMany({
    where: {
      action: { in: [AUDIT_ACTIONS.SALE_RESTORE_STARTED, AUDIT_ACTIONS.SALE_RESTORED] },
      entityId: orderId,
    },
    orderBy: { createdAt: "desc" },
    select: { action: true, meta: true },
  });
  const mine = rows.find((r) => r.meta?.invoiceId === invoiceId);
  if (mine?.action !== AUDIT_ACTIONS.SALE_RESTORE_STARTED) return null;
  const voided = await voidRowOf(db, orderId, invoiceId);
  return voided && voided.id !== mine.meta.voidRowId ? null : (mine.meta as Plan);
}

/** The sale can be brought back whole: it was voided with Void sale, or the business is invoice-led today. */
export async function restoreOffered(
  featureConfig: InvoiceLedConfig | undefined,
  db: any,
  tenantId: string,
  inv: { id: string; orderId: string; status: string },
): Promise<boolean> {
  if (await openRestore(db, inv.orderId, inv.id)) return true;
  if (inv.status !== InvoiceStatus.VOID) return false;
  if (await voidRowOf(db, inv.orderId, inv.id)) return true;
  const order = await db.order.findUnique({
    where: { id: inv.orderId },
    select: { status: true },
  });
  const open = order?.status === OrderStatus.PENDING || order?.status === OrderStatus.DRAFT;
  if (order?.status !== OrderStatus.CANCELLED && !open) return false;
  if (open && !(await newestMeta(db, AUDIT_ACTIONS.ORDER_CANCELLED, inv.orderId))) return false;
  return readInvoiceLed({ featureConfig }, db, tenantId);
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
  const row = await voidRowOf(db, orderId, invoiceId);
  const fromStatus =
    row?.meta.fromStatus ??
    (await newestMeta(db, AUDIT_ACTIONS.ORDER_CANCELLED, orderId))?.fromStatus;
  const status = row
    ? row.meta.voidSale.invoice.status
    : (await newestMeta(db, "invoice.voided", invoiceId))?.before?.status;
  const undelivered = fromStatus !== OrderStatus.DELIVERED;
  // with a record, a sale sent before delivery gets its status and payments back
  if (status && status !== InvoiceStatus.DRAFT && (row || !undelivered)) return undefined;
  return { undelivered, credit: balanceOf(await takenBackCredits(db, invoiceId)) };
}

/**
 * The invoice's credit money, by credit. `own` is this sale's: what the take-back turned into credit, and such a credit
 * applied back on (an earlier void and restore). `older` is any other credit used: it stays the customer's.
 */
async function saleMoney(db: any, payments: any[]) {
  const mine: Array<{ id: string }> = await db.advancePayment.findMany({
    where: {
      id: { in: payments.map((p) => p.advancePaymentId).filter(Boolean) },
      sourcePaymentId: { in: payments.map((p) => p.id) },
    },
    select: { id: true },
  });
  const own = new Map<string, number>();
  const memos = new Map<string, number>();
  const older = new Map<string, number>();
  for (const p of payments) {
    const made = p.creditId ?? mine.find((c) => c.id === p.advancePaymentId)?.id;
    const [into, id] = made
      ? [own, made]
      : p.creditNoteId
        ? [memos, p.creditNoteId]
        : [older, p.advancePaymentId];
    if (id) into.set(id, roundMoney((into.get(id) ?? 0) + p.amount));
  }
  const list = (m: Map<string, number>) =>
    [...m].map(([creditId, amount]) => ({ creditId, amount }));
  return { own: list(own), older: list(older), memos: list(memos) };
}

async function buildPlan(db: any, orderId: string, invoiceId: string): Promise<Plan> {
  const row = await voidRowOf(db, orderId, invoiceId);
  if (row) {
    const { invoice, lines, payments } = row.meta.voidSale;
    const money = await saleMoney(db, payments);
    return {
      invoiceId,
      memos: money.memos,
      older: money.older,
      total: row.meta.voidSale.total,
      voidRowId: row.id,
      fromStatus: row.meta.fromStatus,
      invoice,
      lines,
      payments: money.own,
      orderCredits: row.meta.voidSale.orderCredits,
      officeRows: row.meta.voidSale.officeRows,
      exact: true,
    };
  }
  const billed: any[] = await db.invoiceItem.findMany({
    where: { invoiceId, orderItemId: { not: null } },
    select: { orderItemId: true, qty: true, unitPrice: true, productId: true },
  });
  const sums = new Map<string, Plan["lines"][number]>();
  for (const i of billed) {
    const qty = (sums.get(i.orderItemId)?.deliveredQty ?? 0) + Number(i.qty);
    const line = { id: i.orderItemId, deliveredQty: qty, qty, productId: i.productId };
    sums.set(i.orderItemId, { ...line, unitPrice: Number(i.unitPrice) });
  }
  const inv = await db.invoice.findUnique({ where: { id: invoiceId }, select: { total: true } });
  const before = (await newestMeta(db, "invoice.voided", invoiceId))?.before;
  return {
    invoiceId,
    voidRowId: null,
    fromStatus: (await newestMeta(db, AUDIT_ACTIONS.ORDER_CANCELLED, orderId))?.fromStatus,
    invoice: { status: before?.status },
    total: Number(inv.total),
    lines: [...sums.values()],
    payments: (await takenBackCredits(db, invoiceId)).map((c) => ({
      creditId: c.id,
      amount: Number(c.amount),
    })),
    exact: false,
  };
}

/** No other invoice on the order (voided ones count), and no reopen since this invoice was voided. */
async function untouchedSince(db: any, orderId: string, invoiceId: string): Promise<boolean> {
  if (await db.invoice.count({ where: { orderId, id: { not: invoiceId } } })) return false;
  const voided = await db.auditLog.findFirst({
    where: { action: "invoice.voided", entityId: invoiceId },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  if (!voided) return false;
  return !(await db.auditLog.findFirst({
    where: {
      action: AUDIT_ACTIONS.ORDER_REOPENED,
      entityId: orderId,
      createdAt: { gt: voided.createdAt },
    },
    select: { id: true },
  }));
}

export interface RestoreSaleDeps {
  commission?: Pick<CommissionEngineService, "syncInvoiceCommissionSafe">;
  prisma: PrismaService;
  featureConfig?: InvoiceLedConfig;
  orders: OrdersService;
  invoices: InvoicesService;
  customers: Pick<CustomersService, "applyAdvancePaymentToInvoice">;
}

/**
 * W-2697: undo a Void sale with one press: Reopen order, Unvoid, Mark delivered, Send and apply the credit, each the
 * function a person would run, each its own transaction and skipped when already done. Nothing is rolled back: a stop
 * after the reopen is finished by the same press (`unfinished`).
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
  const orderId: string | null = inv.orderId;
  const isVoid = inv.status === InvoiceStatus.VOID;
  let plan = orderId ? await openRestore(db, orderId, id) : null;
  if (!plan) {
    if (!isVoid) return inv;
    if (
      !orderId ||
      !(await restoreOffered(featureConfig, db, tenantId, {
        id,
        orderId,
        status: inv.status,
      }))
    )
      return invoices.unvoidInvoice(id, user, dto);
  }
  const order = await db.order.findUnique({
    where: { id: orderId! },
    select: { status: true },
  });
  // W-2697: every question and every refusal comes BEFORE the first write.
  let ack: iGate.Ack;
  if (isVoid) {
    await uGate.assertUnvoidCustomerParity(
      db,
      { customerId: inv.customerId, orderId },
      inv.customerId,
    );
    ack = await assertRestorable(deps, { ...inv, id, orderId } as VoidedInvoice, dto, user);
  }
  if (!plan) {
    plan = await buildPlan(db, orderId!, id);
    const cancelled = order?.status === OrderStatus.CANCELLED;
    if (!plan.exact && cancelled && (await untouchedSince(db, orderId!, id)))
      await takeFromOrder(db, orderId!, plan);
    await mark(db, AUDIT_ACTIONS.SALE_RESTORE_STARTED, orderId!, user, plan);
  }

  if (order?.status === OrderStatus.CANCELLED) await orders.reopenOrder(orderId!, user, dto, true);
  let amendedPeriod: unknown;
  if (isVoid)
    ({ amendedPeriod } = (await invoices.unvoidInvoice(id, user, { ...dto, ...ack })) as {
      amendedPeriod?: unknown;
    });

  // The sale is open from here: a stop answers with what is left, and the same press finishes it.
  let done: Awaited<ReturnType<typeof finish>> | undefined;
  try {
    done = await finish(deps, orderId!, plan, inv.customerId, user);
    await mark(db, AUDIT_ACTIONS.SALE_RESTORED, orderId!, user, { invoiceId: id });
  } catch (e) {
    logger.warn(`restore of invoice ${id} stopped: ${(e as Error).message}`);
  }

  const after = (await invoices.findOne(id, user)) as Record<string, any>;
  const draft = after.status === InvoiceStatus.DRAFT;
  const held = await creditsLeft(db, plan.invoiceId, plan.payments);
  const older = await creditsLeft(db, plan.invoiceId, plan.older ?? []);
  const memo = await creditsLeft(db, plan.invoiceId, plan.memos ?? [], true);
  return {
    ...after,
    amendedPeriod,
    ...(plan.exact ? {} : { noRecord: true }),
    ...(memo ? { creditMemoNotApplied: memo } : {}),
    ...(older ? { customerCreditNotApplied: older } : {}),
    ...(done?.changed ? { changedSinceVoid: true } : {}),
    ...(done ? {} : { unfinished: { creditNotApplied: held } }),
    ...(done && draft
      ? { leftAsDraft: true, undelivered: after.order?.status !== OrderStatus.DELIVERED }
      : {}),
    // issued or not, credit that did not go back on is named
    ...(done && (draft || held) ? { creditHeld: held } : {}),
    ...(done?.used || done?.bounced
      ? {
          creditUsed: done.used,
          creditBounced: done.bounced,
          creditShort: confirmedBalance(after.total, after.payments),
        }
      : {}),
  };
}

const mark = (
  db: any,
  action: string,
  orderId: string,
  user: JwtPayload,
  meta: Plan | { invoiceId: string },
) =>
  db.auditLog.create({
    data: {
      userId: user.sub,
      impersonatedBy: user.impersonatedBy ?? null,
      action,
      entityType: "Order",
      entityId: orderId,
      meta,
    },
  });

/** How much of the planned payments is not on the invoice, and is still there to put on it. */
async function creditsLeft(db: any, invoiceId: string, payments: Plan["payments"], memo = false) {
  let left = 0;
  for (const p of payments) {
    const where = { id: p.creditId };
    const c = memo
      ? await db.creditNote.findUnique({ where })
      : await db.advancePayment.findUnique({ where });
    const spare =
      c?.status === "VOID"
        ? 0
        : Number(memo ? (c?.amount ?? 0) - (c?.amountUsed ?? 0) : c?.balance);
    const by = memo ? { creditNoteId: p.creditId } : { advancePaymentId: p.creditId };
    const missing = p.amount - (await applied(db, invoiceId, by));
    left += Math.max(0, Math.min(missing, spare || 0));
  }
  return roundMoney(left);
}

/** What the invoice's live payment rows of one credit, or of some credit memos, add up to. */
async function applied(db: any, invoiceId: string, by: object): Promise<number> {
  const rows: Array<{ amount: unknown }> = await db.invoicePayment.findMany({
    where: { invoiceId, ...by, status: { not: "VOID" } },
    select: { amount: true },
  });
  return roundMoney(rows.reduce((s, r) => s + Number(r.amount), 0));
}

/** Delivery, invoice status, payments: each reads what is there now and does only what is missing. */
async function finish(
  deps: RestoreSaleDeps,
  orderId: string,
  plan: Plan,
  customerId: string,
  user: JwtPayload,
) {
  const { prisma } = deps;
  const db = prisma.forTenant();
  const id = plan.invoiceId;
  const readOrder = async () =>
    (await db.order.findUnique({
      where: { id: orderId },
      select: { status: true, deliveredAt: true },
    }))!;
  const none = { used: 0, bounced: 0, changed: false };
  // the order changed by hand since the void: nothing is delivered or issued for the person
  const changed = await linesChanged(db, orderId, plan);
  let order = await readOrder();
  const wasDelivered = plan.fromStatus === OrderStatus.DELIVERED;
  if (wasDelivered && !changed && order.status === OrderStatus.PENDING) {
    await raiseAndDeliver(prisma, orderId, plan, order.deliveredAt ?? new Date());
    order = await readOrder();
  }
  await chooseCredits(db, orderId, plan);
  // issued already (by an earlier try, or by hand after a stop): the credit still goes back where it fits
  const at = await db.invoice.findUnique({ where: { id }, select: { status: true } });
  const draft = at!.status === InvoiceStatus.DRAFT;
  if (draft && changed) return { ...none, changed };
  if (draft && wasDelivered && order.status !== OrderStatus.DELIVERED) return none;
  // Reopen leaves it Pending, which the customer may cancel; a Confirmed sale they could not
  if (!changed && plan.fromStatus === OrderStatus.CONFIRMED && order.status === OrderStatus.PENDING)
    await db.order.updateMany({
      where: { id: orderId, status: OrderStatus.PENDING },
      data: { status: OrderStatus.CONFIRMED },
    });
  if (!plan.exact && !wasDelivered) return none; // no record: the credit stays the customer's
  const { status } = plan.invoice;
  if (!status || status === InvoiceStatus.DRAFT) return none;

  // Its own write, not Send: no email, and a sale sent before delivery gets back what it had.
  const tenantId = prisma.getTenantId() as string;
  const tz = await tenantTimeZone(prisma);
  const units = await du.resolveDraftIssueUnits(db, id, deps.invoices["entitlements"]);
  const words = await du.loadDraftBaseLabels(db, tenantId, id);
  await prisma.tenantTransaction(async (tx) => {
    const row = await tx.invoice.findUnique({
      where: { id },
      select: { total: true, dueDate: true },
    });
    // a paid 0.00 invoice has no payment to make it Paid again: ask what Send asks
    const nothingOwed =
      status === InvoiceStatus.PAID && Number(row!.total) === 0
        ? statusFromPayments(0, 0, row!.dueDate, InvoiceStatus.SENT, tz, "NOT_PAID")
        : undefined;
    const paid = status === InvoiceStatus.PAID || status === InvoiceStatus.PARTIAL;
    const moved = await tx.invoice.updateMany({
      where: { id, status: InvoiceStatus.DRAFT },
      data: {
        status: nothingOwed ?? (paid ? InvoiceStatus.SENT : (status as InvoiceStatus)),
        ...(plan.invoice.sentAt ? { sentAt: new Date(plan.invoice.sentAt) } : {}),
      },
    });
    if (moved.count) {
      await du.writeIssueDisplayUnits(tx, id, units);
      await du.writeIssueBaseLabels(tx, id, tenantId, words);
      await auditInvoiceMarkedSent(tx, { id, tenantId }, auditActorOf(user));
      await deps.commission?.syncInvoiceCommissionSafe(id, tx);
    }
  });

  let used = 0;
  let bounced = 0;
  for (const p of plan.payments) {
    const want = roundMoney(p.amount - (await applied(db, id, { advancePaymentId: p.creditId })));
    if (want <= 0) continue;
    const credit = await db.advancePayment.findUnique({
      where: { id: p.creditId },
      select: { balance: true, sourcePaymentId: true },
    });
    const inv = await db.invoice.findUnique({ where: { id }, include: { payments: true } });
    const due = confirmedBalance(inv!.total, inv!.payments);
    const amount = Math.min(want, Number(credit?.balance ?? 0), due);
    const apply = () =>
      deps.customers.applyAdvancePaymentToInvoice(
        p.creditId,
        { invoiceId: id, amount },
        customerId,
        recorderOf(user, "STAFF"),
      );
    // a busy lock is tried once more before it counts as a stop
    if (amount > 0)
      await apply().catch((e) => {
        if (e instanceof HttpException && [409, 503].includes(e.getStatus())) return apply();
        throw e;
      });
    const short = roundMoney(Math.min(want, due) - amount);
    if (short <= 0) continue;
    const source = await db.invoicePayment.findUnique({
      where: { id: credit?.sourcePaymentId ?? "" },
      select: { status: true },
    });
    if (source?.status === "VOID") bounced = roundMoney(bounced + short);
    else used = roundMoney(used + short);
  }
  if (plan.invoice.paidAt)
    await db.invoice.updateMany({
      where: { id, status: InvoiceStatus.PAID },
      data: { paidAt: new Date(plan.invoice.paidAt) },
    });
  return { used, bounced, changed: false };
}

const plain = (v: unknown) => (v !== null && typeof v === "object" ? Number(v) : v);

/** No record and the sale untouched: the order as it stands is what every later press compares against. */
async function takeFromOrder(db: any, orderId: string, plan: Plan): Promise<void> {
  const order = await db.order.findUnique({ where: { id: orderId }, select: { total: true } });
  const billed = new Map(plan.lines.map((l) => [l.id, l.deliveredQty]));
  plan.total = Number(order.total);
  plan.lines = (await db.orderItem.findMany({ where: { orderId } })).map((l: any) => ({
    id: l.id,
    deliveredQty: billed.get(l.id) ?? 0,
    ...Object.fromEntries(SOLD_AS.map((k) => [k, plain(l[k])])),
  }));
}

async function linesChanged(db: any, orderId: string, plan: Plan): Promise<boolean> {
  const order = await db.order.findUnique({ where: { id: orderId }, select: { total: true } });
  if (plan.total != null && Number(order.total) !== plan.total) return true;
  const lines: any[] = await db.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" }, qty: { gt: 0 } },
  });
  const was = new Map(plan.lines.map((l) => [l.id, l]));
  return (
    lines.some((l) => {
      const w = was.get(l.id);
      return !w || SOLD_AS.some((k) => w[k] !== undefined && w[k] !== plain(l[k]));
    }) || plan.lines.some((w) => w.qty && !lines.some((l) => l.id === w.id))
  );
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

/** The credit memos chosen on the order: the cancel deleted the choices. */
async function chooseCredits(db: any, orderId: string, plan: Plan) {
  if (!plan.orderCredits?.length) return;
  const live: Array<{ id: string; tenantId: string | null }> = await db.creditNote.findMany({
    where: { id: { in: plan.orderCredits.map((c) => c.creditNoteId) } },
    select: { id: true, tenantId: true },
  });
  await db.orderCreditNote.createMany({
    data: plan.orderCredits.flatMap((c) => {
      const memo = live.find((m) => m.id === c.creditNoteId);
      return memo ? [{ ...c, orderId, tenantId: memo.tenantId }] : [];
    }),
    skipDuplicates: true,
  });
}

/**
 * The delivered figures go back AFTER the reopen took the stock (written first, a cut line would take none), in one
 * transaction with the Delivered status: an order that moved on has nothing raised.
 */
async function raiseAndDeliver(prisma: PrismaService, orderId: string, plan: Plan, at: Date) {
  await prisma.tenantTransaction(async (tx) => {
    // the Order row first, as an order save takes it: lines before it deadlock
    await lockOrderRow(tx, prisma.getTenantId() ?? null, orderId);
    const lines: Array<{ id: string; productId: string; tenantId: string; deliveredQty: unknown }> =
      await tx.orderItem.findMany({
        where: { orderId, productId: { not: null } },
        select: { id: true, productId: true, tenantId: true, deliveredQty: true },
      });
    // each office record gets its own figure back (4 and 6, not one 10)
    for (const row of plan.officeRows ?? [])
      await tx.deliveryMutation.updateMany({
        where: { id: row.id, orderId, quantityDelivered: { lt: row.quantity } },
        data: { quantityDelivered: row.quantity },
      });
    const basis = await deliveredBasisByLine(tx, orderId);
    for (const li of lines) {
      const was = plan.lines.find((l) => l.id === li.id)?.deliveredQty ?? 0;
      if (Number(li.deliveredQty) >= was) continue;
      if (!hasDeliveryEvidence(basis, li.id)) continue; // never recorded: the delivered stamp fills it
      const qty = was - (basis.byLineId.get(li.id) ?? 0);
      if (qty > 0)
        await restateLineEvidence(
          tx,
          { orderId, tenantId: li.tenantId, evidence: [] },
          li,
          qty, // no office sum is passed, so this writes ONE office row of the missing quantity
          "OFFICE",
        );
      await tx.orderItem.update({ where: { id: li.id }, data: { deliveredQty: was } });
    }
    await markSaleDelivered(
      { tenantTransaction: (fn: any) => fn(tx) },
      orderId,
      at,
      OrderStatus.PENDING,
    );
  });
}
