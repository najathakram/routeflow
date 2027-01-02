import { BadRequestException, Logger } from "@nestjs/common";
import { orderToBill } from "./invoice-line-name";
import type { BillOpts } from "../orders/line-discounts";
import { InvoiceStatus } from "@prisma/client";
import { draftBillsLessThanOrder } from "./invoice-partition";
import { isNsfLine } from "./nsf-line";
import { settleOrderCents } from "./finalize-order-recompute";
import {
  differsBeyond,
  judgedTotalsOf,
  orderAllocationToleranceCents,
  tenantPreferredRate,
} from "./stored-tax-state";
import { REVISION_SELECT } from "./invoice-audit";
import { auditDiscount, handBack, shiftDiscount, unbilledDiscount } from "./order-discount-share";
import { applyComposedLineEdits } from "./invoice-composed-edit";
import { keptDiscounts, roundMoney, taxRateBaseOf, type DiscountTaxBase } from "@routeflow/pricing";
import { BLOCKING_PAYMENT } from "./payment-predicates";
import { creditByLineOf } from "./invoice-edit-policy";
import { discountModeOf } from "../common/discount-tax-mode";
import { sumInvoiceTotalsStrict } from "../common/money-invariants.util";
import { UnitLineSplitError } from "../orders/unit-line-split";
import type { InvoicesService } from "./invoices.service";
// discount-source: exempt (discountModeOf(order) reads the ORDER's own createdAt; the order loader uses include, which returns every scalar)

const logger = new Logger("PartialPriceFollow");

/**
 * SA-760 Q-760-1 (OWNER answer 10-10): when an admin / operator order edit changes the PRICE of a line that
 * a partial invoice bills, a DRAFT partial FOLLOWS (unit price, discount, tax / category snapshot, then the
 * invoice total) and an ISSUED (non-DRAFT) partial never changes: it is listed so the UI can say so.
 *
 *   - Price only. The partial never gains or loses a line and its quantities never change (the partition
 *     stands); a PARTIAL is never re-billed to the full order. A qty-only edit changes nothing here.
 *   - One planner, two consumers: `applyPartialPriceFollow` writes the plan (inside the R-1 lock order), and
 *     P-3's overpay judge reads the same plan (`planned drafts' total`) so an edit that would overpay a DRAFT
 *     partial carrying external payments refuses with the same 409.
 *   - Money: every figure goes through the invoice-line builder (`@routeflow/pricing`'s proration, telescoped
 *     over what the order line has already billed) and `roundMoney`.
 *   - Eligibility: an order invoice that the rebuild paths leave alone: the order has more than one live
 *     invoice, or its only invoice bills less than the order. A sole invoice billing the whole order is the
 *     MIRROR (reconcile / re-sync restate it, SA-763 R6); it is not a partial.
 */
export interface FollowDeps {
  /** InvoicesService.buildInvoiceItemData, bound. */
  buildItem(li: any, qty: number, tenantId: string | null, opts: BillOpts): any;
  /** InvoicesService.orderDerivedTaxRate, bound. */
  taxRateOf(
    order: { tax?: unknown; subtotal?: unknown; discountAmount?: unknown },
    isTaxExempt: boolean,
    discountBase: DiscountTaxBase,
  ): number;
  /** InvoicesService.applyMsrpSnapshots, bound (stamps each rebuilt line's MSRP like every other builder). */
  applyMsrp(db: any, customerId: string, items: any[]): Promise<void>;
  tenantId: string | null;
  /** W-2667: rows of goods a full list left out: they come off, and nothing is re-priced. */
  drop?: string[];
  unbilled?: number; // W-3086: `unbilledDiscount` before the edit
  only?: string[]; // W-2938: order lines to re-price; their drafts are reported as changed
}
export type FollowArgs = [string, any?, string[]?, number?, string[]?];

/** B1461: the ONE regulated-ledger funnel's own signature (INVOICE_BILLED -> syncInvoiceEntries). */
type ResyncInvoiceLedger = InvoicesService["resyncInvoiceLedger"];
/**
 * B1461, apply-only (plan mode never gets a writer): `resyncInvoiceLedger` bound by the caller to the order
 * and the transaction INSIDE `inOrderBillingTx`, under the Order -> Invoices locks. A DRAFT partial books SALE
 * rows at creation (SA-962 row 721), so a followed price must reach them.
 */
export type FollowLedgerResync = (
  invoiceId: string,
  items: Parameters<ResyncInvoiceLedger>[2],
) => ReturnType<ResyncInvoiceLedger>;

/** Nothing to follow (no live invoice on the order). */
export const noFollow = () => ({
  issuedPartialsUnchanged: [] as FollowPlan["issuedPartialsUnchanged"],
  followed: [] as string[],
  rows: [] as any[], // W-3086: the followed drafts as stored now
});

/** Most edits touch an order with no live invoice at all: the caller opens no transaction for that. */
export async function hasLiveOrderInvoice(db: any, orderId: string): Promise<boolean> {
  return (await db.invoice.count({ where: { orderId, status: { not: InvoiceStatus.VOID } } })) > 0;
}

export interface FollowDraftPlan {
  invoiceId: string;
  invoiceNumber: string;
  /** The invoice status as read: applyComposedLineEdits re-checks that only a DRAFT is written. */
  status: string;
  itemUpdates: Array<{ id: string; data: Record<string, unknown> }>;
  /** The invoice's item rows as read (before the follow): the composed-line step compares against them. */
  storedRows: any[];
  subtotal: number;
  discount: number;
  /** W-3086: the draft as read, what no longer fits its goods, and its figures at a discount. */
  was: any;
  cut: number;
  priceAt(discount: number): Pick<FollowDraftPlan, "subtotal" | "discount" | "taxAmount" | "total">;
  taxAmount: number;
  total: number;
}
export interface FollowPlan {
  drafts: FollowDraftPlan[];
  issuedPartialsUnchanged: Array<{ invoiceId: string; invoiceNumber: string | null }>;
  hand: Map<string, number>; // W-3086: what the other drafts hand back
}

const PRICE_EPS = 0.00005;
/** More than rounding noise (two cents) between the rebuilt and the stored line money. */
const MONEY_EPS = 0.02;
const samePrice = (a: unknown, b: unknown) => Math.abs(Number(a ?? 0) - Number(b ?? 0)) < PRICE_EPS;

export async function planPartialPriceFollow(
  deps: FollowDeps,
  db: any,
  orderId: string,
): Promise<FollowPlan> {
  const none: FollowPlan = { drafts: [], issuedPartialsUnchanged: [], hand: new Map() };
  const invoices: any[] = await db.invoice.findMany({
    // discount-source: exempt (the mode comes from the ORDER (discountModeOf(order)))
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    orderBy: [{ createdAt: "asc" }, { invoiceNumber: "asc" }],
    select: {
      ...REVISION_SELECT.header,
      id: true,
      orderId: true,
      invoiceNumber: true,
      status: true,
      subtotal: true,
      sentAt: true, // W-3086: was it ever sent
      internalNotes: true,
      items: {
        select: {
          ...REVISION_SELECT.line,
          orderItemId: true,
          compositionMode: true, // applyComposedLineEdits reads it
          originalPrice: true,
          priceType: true,
          unitsPerBox: true,
          promoFreeUnits: true, // the staleness rule compares it (BUY_N_GET_M lines)
          categoryTaxAmount: true,
          taxRate: true, // W-3748: a charge added by hand has its own
          systemKind: true,
          lineDiscount: true, // W-3647
        },
      },
    },
  });
  if (invoices.length === 0) return none;
  const order = await orderToBill(db, { id: orderId });
  if (!order) return none;
  const lineById = new Map<string, any>(order.lineItems.map((li: any) => [li.id, li]));
  if (invoices.length === 1 && !draftBillsLessThanOrder(invoices[0].items, order.lineItems))
    return none; // the sole mirror: the reconcile / re-sync paths own it
  const customer = await db.customer.findFirst({
    where: { id: order.customerId },
    select: { isTaxExempt: true },
  });
  const isTaxExempt = !!customer?.isTaxExempt;
  const business = await tenantPreferredRate(db);
  const orderMode = discountModeOf(order); // SA-1141 R4: a derived draft takes the ORDER's mode

  const billedBefore = new Map<string, number>(); // orderItemId -> qty billed by EARLIER live invoices
  // W-3453: read back from a few cents of tax it is off: first the business's own, then the line's, where that gives the order's tax
  const base = taxRateBaseOf(+order.subtotal, +(order.discountAmount ?? 0), orderMode);
  const gives = (r: number | null) => !!r && roundMoney(base * r) === Number(order.tax);
  const still: FollowDraftPlan[] = []; // W-3453: no price moved on them
  const plan: FollowPlan = { drafts: [], issuedPartialsUnchanged: [], hand: new Map() };
  for (const inv of invoices) {
    const priorOf = (orderItemId: string) => billedBefore.get(orderItemId) ?? 0;
    // Rebuild every order-linked line of this invoice at its OWN qty through the invoice-line builder; a line
    // is stale when its price fields moved, its BOGO free units moved, or the money the order line now
    // implies differs from what the invoice stored by more than rounding (a line-discount-only change moves
    // the order line's subtotal with the unit price untouched). A qty-only edit scales the line's subtotal
    // with its qty, so it rebuilds to the same figure and is not stale. A line the builder cannot rebuild
    // (a legacy shape it refuses) is left alone rather than blocking the edit.
    const fresh = new Map<string, any>();
    for (const it of inv.items) {
      const li = it.orderItemId ? lineById.get(it.orderItemId) : undefined;
      if (deps.drop || !li || isNsfLine(it) || deps.only?.includes(li.id) === false) continue;
      let f: any;
      try {
        f = deps.buildItem(li, Number(it.qty), deps.tenantId, {
          priorBilledQty: priorOf(it.orderItemId),
          invoiceId: inv.id,
          priorPack: it.unitsPerBox,
        });
      } catch (err) {
        // Only the builder's own REFUSALS (a fractional-piece bill, a unit line missing its split) skip the
        // line; anything else is a real fault and must surface. The skip is logged, never silent.
        if (!(err instanceof BadRequestException) && !(err instanceof UnitLineSplitError))
          throw err;
        logger.warn(
          `price follow skipped a line the builder refuses: invoice ${inv.id} item ${it.id}: ${(err as Error).message}`,
        );
        continue;
      }
      const stale =
        !samePrice(it.unitPrice, li.unitPrice) ||
        // no original price means the same as one equal to the price: not a moved price
        !samePrice(it.originalPrice ?? it.unitPrice, li.originalPrice ?? li.unitPrice) ||
        (it.priceType ?? "STANDARD") !== (li.priceType ?? "STANDARD") ||
        Number(f.promoFreeUnits ?? 0) !== Number(it.promoFreeUnits ?? 0) ||
        Math.abs(Number(f.subtotal) - Number(it.subtotal)) > MONEY_EPS;
      if (stale) fresh.set(it.id, f);
    }
    const rows = inv.items.filter((it: any) => !deps.drop?.includes(it.id));
    const moved = fresh.size > 0 || rows.length < inv.items.length;
    const at = { discount: 0, shipping: 0, isTaxExempt, discountBase: orderMode };
    // W-3453: one rate for the whole order: an open draft whose own lines give its tax follows where another one does
    const joins =
      inv.status === InvoiceStatus.DRAFT &&
      !(deps.drop || deps.only || isTaxExempt) &&
      gives(business) &&
      !differsBeyond(
        judgedTotalsOf(rows, at, inv.discount).tax,
        inv.taxAmount,
        orderAllocationToleranceCents(invoices.length),
      );
    if (moved || joins) {
      if (inv.status !== InvoiceStatus.DRAFT) {
        plan.issuedPartialsUnchanged.push({ invoiceId: inv.id, invoiceNumber: inv.invoiceNumber });
      } else {
        await deps.applyMsrp(db, order.customerId, [...fresh.values()]);
        const rate = deps.taxRateOf(order, isTaxExempt, orderMode);
        const rateOf = (it: any) => {
          const own = Number(it.taxRate ?? 0);
          if (isNsfLine(it)) return 0;
          if (!it.orderItemId) return own;
          return isTaxExempt ? rate : ([business, own].find(gives) ?? rate);
        };
        const itemUpdates: FollowDraftPlan["itemUpdates"] = [...fresh].map(([id, f]) => ({
          id,
          data: {
            unitPrice: f.unitPrice,
            ...(Number(inv.items.find((i: any) => i.id === id)?.unitsPerBox) === 1 && {
              unitsPerBox: f.unitsPerBox,
            }),
            pricedAt: f.pricedAt,
            msrp: f.msrp,
            promoFreeUnits: f.promoFreeUnits,
            originalPrice: f.originalPrice,
            priceType: f.priceType,
            // H3b: the override reason and author follow the override price they explain (staff-only).
            overrideReason: f.overrideReason,
            overriddenBy: f.overriddenBy,
            discount: f.discount,
            lineDiscount: f.lineDiscount,
            subtotal: f.subtotal,
            taxRate: rateOf(inv.items.find((it: any) => it.id === id)),
            categoryTaxAmount: isTaxExempt ? 0 : f.categoryTaxAmount,
            categoryTaxType: f.categoryTaxType,
            categoryTaxRate: f.categoryTaxRate,
            categoryPriceIncludesTax: f.categoryPriceIncludesTax,
          },
        }));
        // the other lines store the rate the draft is taxed at, or its next change counts with an old one
        for (const it of rows)
          if (it.orderItemId && !fresh.has(it.id) && rateOf(it) !== Number(it.taxRate ?? 0))
            itemUpdates.push({ id: it.id, data: { taxRate: rateOf(it) } });
        // The draft's money after the follow, by the ONE totals formula (sumInvoiceTotals, B1043): stale lines at
        // their fresh figures, the rest as stored; the NSF fee line is untaxed (rate 0)
        // and a line that no order line stands behind keeps the rate it was billed at (W-3748).
        const priced = rows.map((it: any) => {
          const f = fresh.get(it.id);
          return {
            subtotal: f ? f.subtotal : it.subtotal,
            taxRate: rateOf(it),
            categoryTaxAmount: f ? f.categoryTaxAmount : it.categoryTaxAmount,
          };
        });
        const priceAt = (discount: number) => {
          const at = { discount, shipping: Number(inv.shippingFee ?? 0), isTaxExempt };
          const sums = sumInvoiceTotalsStrict(priced, { ...at, discountBase: orderMode });
          return { subtotal: sums.subtotal, discount, taxAmount: sums.tax, total: sums.total };
        };
        (moved ? plan.drafts : still).push({
          invoiceId: inv.id,
          invoiceNumber: inv.invoiceNumber,
          status: inv.status,
          itemUpdates,
          storedRows: rows,
          was: inv,
          cut: 0,
          priceAt,
          ...priceAt(0),
        });
      }
    }
    for (const it of inv.items)
      if (it.orderItemId)
        billedBefore.set(it.orderItemId, priorOf(it.orderItemId) + Number(it.qty ?? 0));
  }
  // never one left below what is paid, pending or credited on it (that would stop the save), nor a sent one that goes up
  for (const d of plan.drafts.length ? still : []) {
    const where = { invoiceId: d.invoiceId, ...BLOCKING_PAYMENT };
    const paid: any[] = await db.invoicePayment.findMany({ where, select: { amount: true } });
    const ids = d.storedRows.map((r) => r.id);
    const { creditedSum = 0 } = await creditByLineOf(db, d.invoiceId, ids);
    const held = roundMoney(paid.reduce((t, p) => t + Number(p.amount), creditedSum));
    const { total } = d.priceAt(Math.min(+d.was.discount, d.subtotal));
    const sent = d.was.sentAt || d.was.internalNotes?.includes("reverted to Draft");
    const up = sent && roundMoney(total - Number(d.was.total)) > 0.01; // a cent is the exact tax
    if (held <= total && !up) plan.drafts.push(d);
  }
  // W-3086: each discount follows its goods: cut to fit, or back where a save cut it
  const goods = new Map(plan.drafts.map((d) => [d.invoiceId, d.subtotal]));
  plan.hand = await handBack(db, invoices, goods);
  for (const d of plan.drafts) {
    const has = Number(d.was.discount ?? 0) + (plan.hand.get(d.invoiceId) ?? 0);
    const discount = roundMoney(Math.min(has, Math.max(0, d.subtotal)));
    Object.assign(d, d.priceAt(discount), { cut: roundMoney(has - discount) });
    plan.hand.delete(d.invoiceId);
  }
  return plan;
}

/** A draft the follow writes, for the order edit's judge; `kept`: the line discounts it bills (W-3647). */
export const followFigures = (d: FollowPlan["drafts"][number]) => {
  const next = new Map<string, object>(d.itemUpdates.map((u) => [u.id, u.data]));
  const kept = keptDiscounts(d.storedRows.map((r) => ({ ...r, ...next.get(r.id) })));
  return { invoiceId: d.invoiceId, projectedTotal: d.total, kept };
};

/** Write the DRAFT partials' plan (price fields and totals only) and report the issued ones left alone. */
export async function applyPartialPriceFollow(
  deps: FollowDeps,
  db: any,
  orderId: string,
  resyncLedger: FollowLedgerResync,
): Promise<ReturnType<typeof noFollow>> {
  const plan = await planPartialPriceFollow(deps, db, orderId);
  for (const d of plan.drafts) {
    if (deps.drop)
      await db.invoiceItem.deleteMany({
        where: { invoiceId: d.invoiceId, id: { in: deps.drop } },
      });
    for (const u of d.itemUpdates)
      await db.invoiceItem.update({ where: { id: u.id }, data: u.data });
    // A FIXED composed line keeps its component rows' display price on the line's new net: the SAME step a
    // DRAFT invoice edit runs (price change, qty untouched -> displayUnitPrice4 re-stamped, ids stay put).
    await applyComposedLineEdits(
      db,
      { id: d.invoiceId, status: d.status, tenantId: deps.tenantId },
      d.itemUpdates.map((u) => ({
        rowId: u.id,
        untouched: !("subtotal" in u.data),
        data: { qty: d.storedRows.find((r) => r.id === u.id)?.qty, subtotal: u.data.subtotal },
      })),
      d.storedRows,
    );
    const now = await db.invoice.update({
      where: { id: d.invoiceId },
      include: { items: true },
      data: {
        subtotal: d.subtotal,
        discount: d.discount,
        taxAmount: d.taxAmount,
        total: d.total,
        pdfUrl: null,
      },
    });
    await auditDiscount(db, { ...d.was, moved: d.discount - Number(d.was.discount ?? 0) }, now); // W-3086
    // B1461: re-sync the draft's ledger rows from its FULL rows as now stored (the planner's select lacks the
    // tracked category and the pack the ledger lines need). The line ids stayed put, so only a re-priced
    // regulated line writes a REVERSAL + SALE pair; the draft's live returns stand.
    await resyncLedger(
      d.invoiceId,
      await db.invoiceItem.findMany({ where: { invoiceId: d.invoiceId } }),
    );
  }
  const followed = plan.drafts.map((d) => d.invoiceId);
  const own = await unbilledDiscount(db, orderId, deps.unbilled ?? 0);
  const cut = roundMoney(plan.drafts.reduce((t, d) => t + d.cut, own));
  await shiftDiscount(db, orderId, [], { cut, own, hand: plan.hand });
  const rows = await db.invoice.findMany({ where: { id: { in: followed } } }); // discount-source: exempt (reads totals)
  if (deps.only)
    for (const r of rows) r.restatedFrom = plan.drafts.find((d) => d.invoiceId === r.id)!.was;
  const out = { issuedPartialsUnchanged: plan.issuedPartialsUnchanged, followed, rows };
  return settleOrderCents(db, orderId, out); // W-3453: only now do the drafts hold the order's prices
}
