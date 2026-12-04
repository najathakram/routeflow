import { Injectable, NotFoundException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type {
  UpdateFromOrderApply,
  UpdateFromOrderChoice,
  UpdateFromOrderPreview,
  UpdateFromOrderRefusal,
  UpdateFromOrderResult,
} from "@routeflow/types";
import { PrismaService } from "../prisma/prisma.service";
import { discountModeOf } from "../common/discount-tax-mode";
import { InvoicesService } from "./invoices.service";
import { withOrderBillingLock } from "./order-billing-lock";
import { deliveredBasisByLine, deliveredQtyFromBasis } from "./delivered-basis-by-line";
import { ORDER_LINE_INCLUDE } from "./invoice-line-name";
import { applyOrderDerivedTaxRate } from "./manual-invoice-context";
import { editedItemsTotals } from "./invoice-edit-figures";
import { stampFromOrder } from "./invoice-line-position";
import { priorUnitsPerBoxMap } from "./pack-at-sale";
import { isNsfLine } from "./nsf-line";
import { auditRestatement, countLinesChanged } from "./invoice-audit";
import { revisionSides } from "./invoice-revisions";
import { stampOrderItemLinks, type OrderItemLink } from "./invoice-line-relink";
import { planUpdateFromOrder, type UpdateFromOrderPlan } from "./update-from-order.plan";
import { choiceMissing, notAllowed, refusalBody, staleUpdate } from "./update-from-order-refusal";

/** The writers Update from order reuses from InvoicesService: one copier, one MSRP stamp, one ledger funnel. */
export interface UpdateFromOrderDeps {
  build(li: any, qty: number, opts: { priorBilledQty: number; priorPack?: number | null }): any;
  msrp(db: any, customerId: string, items: any[]): Promise<void>;
  ledger(invoiceId: string, orderId: string, items: any[], db: any): Promise<unknown>;
  backSync(orderId: string, tx: any, actor: string | null): Promise<unknown>;
  settleCredits(tx: any, orderId: string): Promise<unknown>;
}

const DELIVERED_BASIS = new Set(["DELIVERED", "PARTIALLY_DELIVERED"]);
const num = (v: unknown) => Number(v ?? 0);

/** The preview is the same build inside a transaction that always rolls back, so its totals are the apply's. */
class DryRun extends Error {
  constructor(readonly preview: UpdateFromOrderPreview) {
    super("update-from-order dry run");
  }
}

/**
 * B1659 PR-C1 (panel 2026-12-04): bring a DRAFT in step with its order, row by row, under the R-1 locks. The draft
 * bills each live order line's target minus what OTHER live invoices bill (never a double bill beside a sent
 * partial); fee and NSF lines stay as they are; links are stamped; the order side follows through the back-sync in
 * the same transaction (SR-4). Never sends.
 */
@Injectable()
export class UpdateFromOrderService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly invoices: InvoicesService,
  ) {}

  async preview(id: string, choices: Record<string, UpdateFromOrderChoice> = {}) {
    try {
      return await this.inLock(id, async (tx) => {
        const built = await this.build(tx, id, choices, null);
        if (built.write) await built.write();
        throw new DryRun(await built.preview());
      });
    } catch (e) {
      if (e instanceof DryRun) return e.preview;
      throw e;
    }
  }

  async apply(id: string, body: UpdateFromOrderApply, actor: string | null, tx?: any) {
    const run = async (db: any): Promise<UpdateFromOrderResult> => {
      const built = await this.build(db, id, body.choices ?? {}, actor);
      if (built.refusal) throw notAllowed(built.refusal);
      if (built.plan.missing.length) throw choiceMissing(built.plan.missing);
      if (built.updatedAt !== new Date(body.expectedUpdatedAt).toISOString()) throw staleUpdate();
      await built.write!();
      const p = await built.preview();
      if (p.newInvoiceTotal !== roundMoney(num(body.expectedNewTotal))) throw staleUpdate();
      if (p.orderTotalAfter !== roundMoney(num(body.expectedOrderTotal))) throw staleUpdate();
      return {
        invoiceId: id,
        invoiceTotal: p.newInvoiceTotal!,
        orderTotal: p.orderTotalAfter!,
        previouslySent: p.previouslySent,
      };
    };
    return tx ? run(tx) : this.inLock(id, run);
  }

  /** Order row, then the order's invoices (SA-760 R-1), in one transaction of the 15 s budget. */
  private async inLock<T>(id: string, fn: (tx: any) => Promise<T>): Promise<T> {
    const head = await this.prisma
      .forTenant()
      .invoice.findFirst({ where: { id }, select: { orderId: true } });
    if (!head) throw new NotFoundException("Invoice not found");
    return this.prisma.tenantTransaction(
      async (tx: any) => {
        if (head.orderId) await withOrderBillingLock(tx, this.prisma.getTenantId(), head.orderId);
        return fn(tx);
      },
      { timeout: 15_000 },
    );
  }

  private async build(
    tx: any,
    id: string,
    choices: Record<string, UpdateFromOrderChoice>,
    actor: string | null,
  ) {
    const deps = this.invoices.fromOrderDeps();
    const invoice = await tx.invoice.findUnique({
      where: { id },
      include: { items: true, payments: true },
    });
    if (!invoice) throw new NotFoundException("Invoice not found");
    const orderId: string | null = invoice.orderId;
    const order = orderId
      ? await tx.order.findUnique({
          where: { id: orderId },
          include: {
            lineItems: { where: { status: { not: "CANCELLED" } }, include: ORDER_LINE_INCLUDE },
          },
        })
      : null;
    const siblings = orderId
      ? await tx.invoice.findMany({
          where: { orderId, id: { not: id }, status: { not: InvoiceStatus.VOID } },
          select: {
            status: true,
            shippingFee: true,
            items: { select: { orderItemId: true, qty: true } },
          },
        })
      : [];
    const refusal = await refusalOf(tx, invoice, siblings);
    const lines: any[] = order?.lineItems ?? [];
    const elsewhere = new Map<string, number>();
    for (const s of siblings)
      for (const it of s.items)
        if (it.orderItemId)
          elsewhere.set(it.orderItemId, (elsewhere.get(it.orderItemId) ?? 0) + num(it.qty));
    const basis =
      order && DELIVERED_BASIS.has(order.status) ? await deliveredBasisByLine(tx, order.id) : null;
    const useDelivered = !!basis && basis.byLineId.size > 0; // order basis until delivery evidence exists (R5 d)
    const priorPack = priorUnitsPerBoxMap(invoice.items);
    const built = new Map<string, any>();
    const planOrder = lines.map((li) => {
      const target = useDelivered ? deliveredQtyFromBasis(li, basis!) : num(li.qty);
      const prior = elsewhere.get(li.id) ?? 0;
      const qty = Math.max(0, target - prior);
      if (qty > 0)
        built.set(
          li.id,
          deps.build(li, qty, { priorBilledQty: prior, priorPack: priorPack.get(li.id) }),
        );
      const b = built.get(li.id);
      return {
        id: li.id,
        productId: li.productId ?? null,
        name: li.productId ? null : (li.name ?? null),
        description: li.product?.name ?? li.name ?? "",
        bill: { qty, unitPrice: num(li.unitPrice), subtotal: b ? roundMoney(num(b.subtotal)) : 0 },
        billedElsewhere: prior,
        unitsPerBox: li.unitsPerBox ?? null,
      };
    });
    const plan = planUpdateFromOrder({
      order: planOrder,
      choices,
      invoice: invoice.items.map((it: any) => ({
        id: it.id,
        productId: it.productId,
        description: it.description,
        qty: num(it.qty),
        unitPrice: num(it.unitPrice),
        subtotal: roundMoney(num(it.subtotal)),
        orderItemId: it.orderItemId,
        unitsPerBox: it.unitsPerBox ?? null,
        nsf: isNsfLine(it),
      })),
    });
    const ready = !refusal && !plan.missing.length && !!order;
    const preview = async (): Promise<UpdateFromOrderPreview> => {
      const inv = ready
        ? await tx.invoice.findUnique({ where: { id }, select: { total: true } })
        : null;
      const ord = ready
        ? await tx.order.findUnique({ where: { id: orderId! }, select: { total: true } })
        : null;
      return {
        invoiceId: id,
        invoiceNumber: invoice.invoiceNumber,
        orderId,
        orderNumber: order?.orderNumber ?? null,
        refusal: refusal ? refusalBody(refusal) : null,
        rows: plan.rows.map(({ invoiceIds: _i, orderItemId: _o, ...r }) => r),
        previouslySent: invoice.sentAt != null,
        invoiceTotalNow: num(invoice.total),
        newInvoiceTotal: inv ? roundMoney(num(inv.total)) : null,
        orderTotalNow: num(order?.total),
        orderTotalAfter: ord ? roundMoney(num(ord.total)) : null,
        updatedAt: new Date(invoice.updatedAt).toISOString(),
      };
    };
    const write = ready
      ? () => this.write(tx, deps, { invoice, order, siblings, plan, built, actor })
      : undefined;
    return { refusal, plan, preview, write, updatedAt: new Date(invoice.updatedAt).toISOString() };
  }

  private async write(
    tx: any,
    deps: UpdateFromOrderDeps,
    s: {
      invoice: any;
      order: any;
      siblings: any[];
      plan: UpdateFromOrderPlan;
      built: Map<string, any>;
      actor: string | null;
    },
  ) {
    const { invoice, order } = s;
    const del: string[] = [];
    const create: any[] = [];
    const links: OrderItemLink[] = [];
    for (const r of s.plan.rows) {
      const fresh = r.orderItemId ? s.built.get(r.orderItemId) : undefined;
      if (r.kind === "WILL_ADD" || r.choice === "USE_ORDER") {
        del.push(...r.invoiceIds);
        if (fresh) create.push(fresh);
      } else if (r.choice === "REMOVE") del.push(...r.invoiceIds);
      else if (r.orderItemId && r.invoiceIds.length === 1)
        links.push({ invoiceItemId: r.invoiceIds[0], orderItemId: r.orderItemId });
    }
    const customer = await tx.customer.findFirst({
      where: { id: order.customerId },
      select: { isTaxExempt: true },
    });
    const exempt = !!customer?.isTaxExempt;
    applyOrderDerivedTaxRate(create, order, exempt, discountModeOf(order));
    await deps.msrp(tx, order.customerId, create);
    const kept = invoice.items.filter((it: any) => !del.includes(it.id));
    const linkOf = new Map(links.map((l) => [l.invoiceItemId, l.orderItemId]));
    const keptData = kept.map((it: any) => ({
      ...it,
      orderItemId: it.orderItemId ?? linkOf.get(it.id) ?? null,
      qty: num(it.qty),
      unitPrice: num(it.unitPrice),
      subtotal: num(it.subtotal),
      discount: num(it.discount),
      taxRate: num(it.taxRate),
      categoryTaxAmount: it.categoryTaxAmount == null ? null : num(it.categoryTaxAmount),
    }));
    stampFromOrder([...keptData, ...create], order.lineItems); // W-1187: the order's order, kept rows included
    const otherFee = s.siblings.reduce((t, x) => t + num(x.shippingFee), 0);
    const fee = Math.max(0, roundMoney(num(order.shippingFee) - otherFee));
    const totals = editedItemsTotals(
      [...keptData, ...create],
      invoice,
      { shippingFee: fee },
      exempt,
    );
    await tx.invoiceItem.deleteMany({ where: { invoiceId: invoice.id, id: { in: del } } });
    await stampOrderItemLinks(tx, invoice.id, links);
    for (const k of keptData)
      if (k.position !== kept.find((x: any) => x.id === k.id).position)
        await tx.invoiceItem.update({ where: { id: k.id }, data: { position: k.position } });
    const tenantId = this.prisma.getTenantId();
    const updated = await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        subtotal: totals.subtotal,
        taxAmount: totals.tax,
        shippingFee: totals.shipping,
        total: totals.total,
        pdfUrl: null,
        items: { create: create.map((c) => ({ ...c, tenantId })) },
      },
      include: { items: true, payments: true },
    });
    await deps.ledger(invoice.id, order.id, updated.items, tx);
    await auditRestatement(tx, {
      orderId: order.id,
      actor: s.actor,
      ...revisionSides(invoice, invoice.items, updated),
      linesChanged: countLinesChanged(invoice.items, updated.items),
      paid: 0, // a draft with any payment row is refused
    });
    await setInvoicedQty(tx, order);
    await deps.backSync(order.id, tx, s.actor); // SR-4: under this tx's held Order row; no advisory inside
    await deps.settleCredits(tx, order.id);
  }
}

/** invoicedQty per live order line = what every live invoice bills on it, through its link (never a blanket reset). */
async function setInvoicedQty(tx: any, order: any) {
  const items = await tx.invoiceItem.findMany({
    where: {
      orderItemId: { in: order.lineItems.map((l: any) => l.id) },
      invoice: { status: { not: InvoiceStatus.VOID } },
    },
    select: { orderItemId: true, qty: true },
  });
  const billed = new Map<string, number>();
  for (const it of items)
    billed.set(it.orderItemId, (billed.get(it.orderItemId) ?? 0) + num(it.qty));
  for (const li of order.lineItems)
    if (num(li.invoicedQty) !== (billed.get(li.id) ?? 0))
      await tx.orderItem.update({
        where: { id: li.id },
        data: { invoicedQty: billed.get(li.id) ?? 0 },
      });
}

/** Every refusal names its next step (O-09). Any payment row counts, any method or status but VOID (R5 b). */
async function refusalOf(
  tx: any,
  invoice: any,
  siblings: any[],
): Promise<UpdateFromOrderRefusal | null> {
  if (invoice.status !== InvoiceStatus.DRAFT) return "NOT_DRAFT";
  if (!invoice.orderId) return "NO_ORDER";
  if (invoice.payments.some((p: any) => p.status !== "VOID")) return "PAYMENT";
  if (invoice.deliveryBatchId) return "BATCH";
  if (invoice.invoiceGroupId) return "GROUP";
  const ids = invoice.items.map((it: any) => it.id);
  const cited =
    (await tx.creditNoteItem.count({ where: { invoiceItemId: { in: ids } } })) +
    (await tx.returnItem.count({ where: { sourceInvoiceItemId: { in: ids } } }));
  if (cited) return "CITED";
  if (siblings.some((x) => x.status === InvoiceStatus.WRITTEN_OFF)) return "WRITTEN_OFF";
  return null;
}
