import { Injectable, NotFoundException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type {
  UpdateFromOrderApply,
  UpdateFromOrderChoice,
  UpdateFromOrderInvoiceBlock,
  UpdateFromOrderPreview,
  UpdateFromOrderRefusal,
  UpdateFromOrderResult,
} from "@routeflow/types";
import { PrismaService } from "../prisma/prisma.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { discountModeOf } from "../common/discount-tax-mode";
import { InvoicesService } from "./invoices.service";
import { inOrderBillingTx } from "./order-billing-lock";
import { findOutOfStepOrders } from "./out-of-step-finder";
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
import { pairOf, planUpdateFromOrder, type UpdateFromOrderPlan } from "./update-from-order.plan";
import { choiceMissing, notAllowed, refusalBody, staleUpdate } from "./update-from-order-refusal";

/** The writers Update from order reuses from InvoicesService: one copier, one MSRP stamp, one ledger funnel. */
export interface UpdateFromOrderDeps {
  /** units_v1: the draft-invoice rewrite guard; the back-sync writes onto the order line that carries the unit. */
  assertRewriteAllowed(db: any, invoice: { id: string; orderId?: string | null }): Promise<void>;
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
    const head = await this.headOf(id, tx);
    // Order row, then the order's invoices (SA-760 R-1), on the caller's tx or an own one of 15 s
    if (!head.orderId)
      return tx ? run(tx) : this.prisma.tenantTransaction(run, { timeout: 15_000 });
    return inOrderBillingTx(this.prisma, tx, head.orderId, run);
  }

  /**
   * B1659 C1b (amendments 3 and 4): the combined write on the ORDER EDIT'S OWN tx. The caller (`judgeEditTail`) holds
   * the R-1 locks and owns the commit; this opens no transaction and takes no advisory lock (SR-4). `refusalPlan` is
   * the preview of a refused staff edit (nothing is written by the caller's throw rolling back). A dry run returns the
   * preview after the write and lets the caller roll back; the confirm refuses like the standalone apply and a stale
   * figure is a 409 carrying a FRESH preview, so the sheet refreshes in place.
   */
  async inEdit(tx: any, orderId: string, block: UpdateFromOrderInvoiceBlock, actor: string | null) {
    const built = await this.build(tx, block.invoiceId, block.choices ?? {}, actor);
    if (built.orderId !== orderId) throw notAllowed("NO_ORDER"); // the block names this order's own invoice
    const dry = block.dryRun === true;
    if (!dry && built.refusal) throw notAllowed(built.refusal);
    if (!dry && built.plan.missing.length) throw choiceMissing(built.plan.missing);
    if (built.write) await built.write();
    const p = await built.preview();
    if (dry) {
      const wouldRefuse = built.refusal
        ? API_ERROR_CODES.UPDATE_FROM_ORDER_NOT_ALLOWED
        : built.plan.missing.length
          ? API_ERROR_CODES.UPDATE_FROM_ORDER_CHOICE_MISSING
          : null;
      return { preview: p, wouldRefuse };
    }
    const b = block as UpdateFromOrderApply;
    if (
      built.updatedAt !== new Date(b.expectedUpdatedAt).toISOString() ||
      p.newInvoiceTotal !== roundMoney(num(b.expectedNewTotal)) ||
      p.orderTotalAfter !== roundMoney(num(b.expectedOrderTotal))
    )
      throw staleUpdate(p);
    return { preview: p, wouldRefuse: null };
  }

  /** The plan of the edited lines for a refused staff edit (read in the edit's tx, which the refusal rolls back). */
  async refusalPlan(tx: any, invoiceId: string) {
    const built = await this.build(tx, invoiceId, {}, null);
    if (built.write) await built.write();
    return built.preview();
  }

  private async headOf(id: string, tx?: any) {
    const head = await (tx ?? this.prisma.forTenant()).invoice.findFirst({
      where: { id },
      select: { orderId: true },
    });
    if (!head) throw new NotFoundException("Invoice not found");
    return head as { orderId: string | null };
  }

  /** The preview's own transaction, under the same locks as the apply. */
  private async inLock<T>(id: string, fn: (tx: any) => Promise<T>): Promise<T> {
    const head = await this.headOf(id);
    if (!head.orderId) return this.prisma.tenantTransaction(fn, { timeout: 15_000 });
    return inOrderBillingTx(this.prisma, undefined, head.orderId, fn);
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
    // lens-1207 + lens-1456: the ONE out-of-step predicate (D's, as the office badge), read ONCE before any write
    // (the write, then the rollback, would say "in step"); it flags a hand-added product line A's edit gate refuses
    const outOfStep = orderId
      ? (await findOutOfStepOrders(tx, invoice.tenantId, { orderId })).found.length > 0
      : false;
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
            items: {
              select: {
                orderItemId: true,
                qty: true,
                productId: true,
                description: true,
                systemKind: true,
              },
            },
          },
        })
      : [];
    const lines: any[] = order?.lineItems ?? [];
    // Sibling lines bound the quantity only (never a link written): the ONE pairing rule, unlinked lines included
    const { billed: elsewhere, ambiguous } = attributeSiblings(siblings, lines);
    const refusal = await refusalOf(tx, invoice, siblings, ambiguous);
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
    // M1: a Keep-invoice row's order figures are what the write did to the order line (the back-sync writes money only
    // when the order is fully covered), read before and after, never what the plan expected
    const orderBefore = new Map<string, { qty: number; subtotal: number }>(
      lines.map((l) => [l.id, { qty: num(l.qty), subtotal: roundMoney(num(l.subtotal)) }]),
    );
    let wrote = false;
    const preview = async (): Promise<UpdateFromOrderPreview> => {
      const inv = ready
        ? await tx.invoice.findUnique({ where: { id }, select: { total: true } })
        : null;
      const ord = ready
        ? await tx.order.findUnique({
            where: { id: orderId! },
            select: { total: true, lineItems: { select: { id: true, qty: true, subtotal: true } } },
          })
        : null;
      const orderAfter = new Map<string, { qty: number; subtotal: number }>(
        wrote && ord
          ? ord.lineItems.map((l: any) => [
              l.id,
              { qty: num(l.qty), subtotal: roundMoney(num(l.subtotal)) },
            ])
          : [],
      );
      return {
        invoiceId: id,
        invoiceNumber: invoice.invoiceNumber,
        orderId,
        orderNumber: order?.orderNumber ?? null,
        refusal: refusal ? refusalBody(refusal) : null,
        rows: plan.rows.map(({ invoiceIds: _i, orderItemId, ...r }) => {
          const was = orderItemId ? orderBefore.get(orderItemId) : undefined;
          const now = orderItemId ? orderAfter.get(orderItemId) : undefined;
          if (!was || !now) return r; // every paired row: what the write did, whatever the choice
          return {
            ...r,
            orderDelta: roundMoney(now.subtotal - was.subtotal),
            lowersOrderLine: now.qty < was.qty || now.subtotal < was.subtotal,
          };
        }),
        previouslySent: invoice.sentAt != null,
        invoiceTotalNow: num(invoice.total),
        newInvoiceTotal: inv ? roundMoney(num(inv.total)) : null,
        orderTotalNow: num(order?.total),
        orderTotalAfter: ord ? roundMoney(num(ord.total)) : null,
        updatedAt: new Date(invoice.updatedAt).toISOString(),
        outOfStep,
      };
    };
    const write = ready
      ? async () => {
          await this.write(tx, deps, { invoice, order, siblings, plan, built, actor });
          wrote = true;
        }
      : undefined;
    return {
      orderId,
      refusal,
      plan,
      preview,
      write,
      updatedAt: new Date(invoice.updatedAt).toISOString(),
    };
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
    await deps.assertRewriteAllowed(tx, invoice); // before any write: a unit-aware line is refused (409 UNIT_AWARE_LINE)
    const del: string[] = [];
    const create: any[] = [];
    const links: OrderItemLink[] = [];
    const pairedTo = new Map<string, string>();
    const live = new Set<string>(order.lineItems.map((l: any) => l.id));
    const relink: OrderItemLink[] = []; // a stored link to a cancelled line, replaced by its live pair
    for (const r of s.plan.rows) {
      const fresh = r.orderItemId ? s.built.get(r.orderItemId) : undefined;
      if (r.kind === "WILL_ADD" || r.choice === "USE_ORDER") {
        del.push(...r.invoiceIds);
        if (fresh) create.push(fresh);
      } else if (r.choice === "REMOVE") del.push(...r.invoiceIds);
      else if (r.orderItemId && r.invoiceIds.length === 1) {
        const item = invoice.items.find((it: any) => it.id === r.invoiceIds[0]);
        const l = { invoiceItemId: r.invoiceIds[0], orderItemId: r.orderItemId };
        if (item?.orderItemId && !live.has(item.orderItemId)) relink.push(l);
        else links.push(l);
        pairedTo.set(l.invoiceItemId, l.orderItemId);
      }
    }
    const customer = await tx.customer.findFirst({
      where: { id: order.customerId },
      select: { isTaxExempt: true },
    });
    const exempt = !!customer?.isTaxExempt;
    applyOrderDerivedTaxRate(create, order, exempt, discountModeOf(order));
    await deps.msrp(tx, order.customerId, create);
    const kept = invoice.items.filter((it: any) => !del.includes(it.id));
    const keptData = kept.map((it: any) => ({
      ...it,
      orderItemId: it.orderItemId ?? pairedTo.get(it.id) ?? null,
      qty: num(it.qty),
      unitPrice: num(it.unitPrice),
      subtotal: num(it.subtotal),
      discount: num(it.discount),
      taxRate: num(it.taxRate),
      categoryTaxAmount: it.categoryTaxAmount == null ? null : num(it.categoryTaxAmount),
      categoryTaxType: it.categoryTaxType ?? null, // the trio is copied from the line itself, never derived here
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
    for (const l of relink)
      await tx.invoiceItem.updateMany({
        where: { id: l.invoiceItemId, invoiceId: invoice.id },
        data: { orderItemId: l.orderItemId },
      });
    for (const k of keptData) {
      const was = kept.find((x: any) => x.id === k.id);
      const data: Record<string, unknown> = {};
      if (k.position !== was.position) data.position = k.position;
      // an exempt customer's levy was zeroed on the copy that fed the total: zero the row too
      if (num(k.categoryTaxAmount) !== num(was.categoryTaxAmount))
        data.categoryTaxAmount = k.categoryTaxAmount;
      if (Object.keys(data).length) await tx.invoiceItem.update({ where: { id: k.id }, data });
    }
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

/** Sibling lines attributed to live order lines by the ONE pairing rule; a line that pairs two or more is `ambiguous`. */
function attributeSiblings(siblings: any[], lines: any[]) {
  const order = lines.map((l) => ({
    id: l.id as string,
    productId: (l.productId ?? null) as string | null,
    name: (l.productId ? null : (l.name ?? null)) as string | null,
  }));
  const live = new Set(order.map((o) => o.id));
  const billed = new Map<string, number>();
  let ambiguous = false;
  for (const s of siblings)
    for (const it of s.items) {
      const p = pairOf({ ...it, nsf: isNsfLine(it) }, order, live);
      if (p.ambiguous) ambiguous = true;
      if (p.id) billed.set(p.id, (billed.get(p.id) ?? 0) + num(it.qty));
    }
  return { billed, ambiguous };
}

/** invoicedQty per live order line = what every non-void invoice bills on it, by the same pairing rule as the plan. */
async function setInvoicedQty(tx: any, order: any) {
  const invoices = await tx.invoice.findMany({
    where: { orderId: order.id, status: { not: InvoiceStatus.VOID } },
    select: {
      items: {
        select: {
          orderItemId: true,
          qty: true,
          productId: true,
          description: true,
          systemKind: true,
        },
      },
    },
  });
  const { billed } = attributeSiblings(invoices, order.lineItems);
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
  unlinkedElsewhere = false,
): Promise<UpdateFromOrderRefusal | null> {
  if (invoice.status !== InvoiceStatus.DRAFT) return "NOT_DRAFT";
  if (!invoice.orderId) return "NO_ORDER";
  // scan-ok: draft-payment-not-void — deliberate: a DRAFT or PENDING row refuses too (decision R5 b, C1-9).
  if (invoice.payments.some((p: any) => p.status !== "VOID")) return "PAYMENT";
  if (invoice.deliveryBatchId) return "BATCH";
  if (invoice.invoiceGroupId) return "GROUP";
  const ids = invoice.items.map((it: any) => it.id);
  const cited =
    (await tx.creditNoteItem.count({ where: { invoiceItemId: { in: ids } } })) +
    (await tx.returnItem.count({ where: { sourceInvoiceItemId: { in: ids } } }));
  if (cited) return "CITED";
  if (siblings.some((x) => x.status === InvoiceStatus.WRITTEN_OFF)) return "WRITTEN_OFF";
  if (unlinkedElsewhere) return "UNLINKED_ELSEWHERE";
  return null;
}
