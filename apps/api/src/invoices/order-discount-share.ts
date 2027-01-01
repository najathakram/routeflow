import { ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { allocateCentsLargestRemainder, roundMoney, toCents } from "@routeflow/pricing";
import type { InvoiceRevisionSource } from "@routeflow/types";
import { discountModeOf } from "../common/discount-tax-mode";
import { assertMoneyInvariantsOrThrow } from "../common/money-invariants.util";
import { currentRequestUserId } from "../tenant/impersonation-context";
import type { TypedFigures } from "./correction/typed-figures";
import { auditRestatement, countLinesChanged } from "./invoice-audit";
import {
  assertEditableUnderLock,
  loadLockedInvoiceForEdit,
  planHeaderOnlyTotals,
  type IssuedEditCtx,
} from "./locked-invoice-edit";
import { revisedRowsOf } from "./invoice-detail-read";
import { editedItemsTotals } from "./invoice-edit-figures";
import { revisionSides } from "./invoice-revisions";
import { allocateOrderRegularTax } from "./manual-invoice-context";
import { isNsfLine } from "./nsf-line";
import { judgeCutAgainstPaid } from "./orderless-cut";
import { taxStateOf, type StoredTaxLine } from "./stored-tax-state";

/**
 * W-3086: the ONE rule for an order's discount over its invoices, beside `shippingLeft` for its fee. Goods bring their
 * share by value, the last goods take what is left, and no invoice gives more than its goods. What an invoice has stored
 * stands (0.00 counts as its share given): nothing is made up for it. Callers hold the Order row's lock.
 */

/** An invoice this save makes (no id) or rebuilds: its order goods, the rows it keeps beside them, its qty per order line. */
export interface DiscountPart {
  id?: string;
  goods: number;
  kept?: number;
  qty: ReadonlyMap<string, number>;
}
/**
 * What a save moves over the order's other open drafts: `cut` no longer fits its own invoice (`own` of it is the share of
 * goods that left unbilled), `hand` is what each has back (+) or hands back (-).
 */
export type Shift = { cut: number; own?: number; hand: ReadonlyMap<string, number> };
/** An invoice as a plan would leave it (the counter's preview), read in place of the stored one. */
export type PlannedInvoice = { id: string; discount: number; taxAmount: number; lines: any[] };

const num = (v: unknown) => Number(v ?? 0);
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

/** How far an invoice's total falls only by more of the order's discount: no cut into a credit memo on it. */
export function moreGiven(was: any, discount: number, tax: number): number | undefined {
  const more = discount - num(was.discount);
  return more > 0 ? more + Math.max(0, num(was.taxAmount) - tax) : undefined;
}

/** `amount` by value over these, never more than each holds. */
function shareByValue(amount: number, over: number[]): number[] {
  const weights = over.map((v) => toCents(Math.max(0, v)));
  const most = sum(weights) / 100;
  return allocateCentsLargestRemainder(roundMoney(Math.min(Math.max(0, amount), most)), weights);
}

/** `amount` to the largest of these first, the older one on a tie, never more than each has room for. */
function largestFirst(amount: number, room: number[]): number[] {
  const out = room.map(() => 0);
  const order = room.map((_, i) => i).sort((a, b) => room[b] - room[a] || a - b);
  for (const i of order) {
    out[i] = roundMoney(Math.min(amount, Math.max(0, room[i])));
    amount = roundMoney(amount - out[i]);
  }
  return out;
}

function qtyByLine(items: any[]): Map<string, number> {
  const qty = new Map<string, number>();
  for (const it of items)
    if (it.orderItemId) qty.set(it.orderItemId, (qty.get(it.orderItemId) ?? 0) + num(it.qty));
  return qty;
}

/** The order's live invoices, and what each has had of its discount. */
async function discountGiven(
  db: any,
  order: any,
  planned: ReadonlyArray<PlannedInvoice> = [],
  typed?: TypedFigures,
) {
  const lines = new Map<string, any>(
    order.lineItems.filter((l: any) => l.status !== "CANCELLED").map((l: any) => [l.id, l]),
  );
  /** What this many of an order line are worth, never more than the line. */
  const worth = (id: string, qty: number) => {
    const l = lines.get(id);
    return num(l?.qty) > 0
      ? (num(l.subtotal) * Math.min(Math.max(0, qty), num(l.qty))) / num(l.qty)
      : 0;
  };
  const value = (qty: ReadonlyMap<string, number>) => sum([...qty].map(([id, q]) => worth(id, q)));
  const stored: any[] = await db.invoice.findMany({
    where: { orderId: order.id, status: { not: InvoiceStatus.VOID } },
    include: { items: true },
  });
  const live = stored.map((i) => {
    if (typed?.discount !== undefined && i.id === typed.invoiceId)
      return { ...i, discount: typed.discount, typedOver: i };
    const next = planned.find((p) => p.id === i.id);
    return next ? { ...i, ...next, items: next.lines } : i;
  });
  const goods = num(order.subtotal) || 1;
  const share = (i: any) =>
    roundMoney((num(order.discountAmount) * value(qtyByLine(i.items))) / goods);
  const had = (i: any) => num(i.discount) || share(i);
  /** What the order's goods beyond these are worth. */
  const open = (billed: ReadonlyMap<string, number>) =>
    sum([...lines.values()].map((l) => worth(l.id, num(l.qty) - (billed.get(l.id) ?? 0))));
  const spare = num(order.discountAmount) - sum(live.map((i) => num(i.discount)));
  /** Of `before`, the share of unbilled goods before the save, what fits neither `room`, those that stay, nor another invoice. */
  const freed = (before: number, room: number) => Math.max(0, Math.min(before, spare) - room);
  return { worth, value, live, had, share, open, freed };
}

/** The share of the goods no invoice bills yet. With `before`, that figure before the save: the part the open drafts now take. */
export async function unbilledDiscount(db: any, orderId: string, before?: number): Promise<number> {
  if (before === 0) return 0;
  const order = await db.order.findUnique({ where: { id: orderId }, include: { lineItems: true } });
  const all = num(order?.discountAmount);
  if (all <= 0) return 0;
  const { live, had, open, freed } = await discountGiven(db, order);
  const goods = open(qtyByLine(live.flatMap((i) => i.items)));
  const share = Math.max(0, Math.min(all - sum(live.map(had)), goods));
  return roundMoney(before === undefined ? share : freed(before, goods));
}

/**
 * What a save's cuts moved off each of these (+) or onto it (-), from its History: `moved` on the "Revised" rows, newest
 * first while each "after" is the figure known. A discount a person typed since ends it.
 */
async function movedOff(db: any, invoices: any[]): Promise<number[]> {
  const where = { ...revisedRowsOf(""), entityId: { in: invoices.map((i) => i.id) } };
  const rows: any[] = await db.auditLog.findMany({ where, orderBy: { createdAt: "desc" } });
  return invoices.map((i) => {
    let had = num(i.discount);
    let off = 0;
    for (const { meta } of rows.filter((r) => r.entityId === i.id)) {
      const before = num(meta.before?.discount);
      if (num(meta.after?.discount) !== had || (meta.moved === undefined && before !== had)) break;
      had = before;
      off -= num(meta.moved);
    }
    return roundMoney(off);
  });
}

/** The same for an invoice made while the goods were worth less than the order's discount: no History line has its rest. */
async function neverGiven(db: any, live: any[], off: number[]): Promise<number[]> {
  const at = live.findIndex((i) => num(i.discount) >= num(i.subtotal));
  if (at < 0) return off;
  const id = live[at].orderId;
  const all = num((await db.order.findUnique({ where: { id } }))?.discountAmount);
  const had = sum(live.map((i) => num(i.discount))) + sum(off) + (await unbilledDiscount(db, id));
  return off.map((v, n) => (n === at ? roundMoney(v + Math.max(0, all - had)) : v));
}

/**
 * An invoice whose goods go up (`goods`: of each the save writes, after it) has back what a cut took from it, never more
 * than the rise: first from the open drafts that have it, then what was lost. A sent invoice keeps what it took.
 */
export async function handBack(db: any, live: any[], goods: ReadonlyMap<string, number>) {
  const rise = (i: any) => (goods.get(i.id) ?? 0) - num(i.subtotal);
  if (!live.some((i) => rise(i) >= 0.005)) return new Map<string, number>();
  const off = await neverGiven(db, live, await movedOff(db, live));
  const took: number[] = [];
  for (const [n, i] of live.entries()) {
    const has = off[n] < 0 && i.status === InvoiceStatus.DRAFT;
    took.push(has && (goods.has(i.id) || (await withMore(db, i, off[n]))) ? -off[n] : 0);
  }
  const room = (i: any) => (goods.get(i.id) ?? 0) - num(i.discount);
  const most = live.map((i, n) => Math.min(off[n], rise(i), room(i)));
  const back = largestFirst(sum(off) + sum(took), most);
  const less = largestFirst(sum(back), took);
  return new Map(live.map((i, n) => [i.id as string, roundMoney(back[n] - less[n])]));
}

/**
 * The discount of each of these invoices, and `taxed`: the order's tax for the goods of new ones together (the last goods
 * take what the others leave of it), in the shape the tax allocators read. `shift`: what moves over the other drafts.
 * `stored`: each part's row before the save, and what is `moved` onto it. `unbilled`: what `unbilledDiscount` said before it.
 * `typed`: a person set the discount of one of them (W-3150): that stands, and more than its goods is refused as on a new one.
 */
export async function orderDiscountShare(
  db: any,
  order: any,
  parts: DiscountPart[],
  planned?: ReadonlyArray<PlannedInvoice>,
  unbilled = 0,
  typed?: TypedFigures,
): Promise<{
  discounts: number[];
  shift: Shift;
  taxed: { tax: number; subtotal: number };
  siblings: number;
  stored: any[];
}> {
  const { worth, value, live, had, open, freed } = await discountGiven(db, order, planned, typed);
  const all = num(order.discountAmount);
  const stored = parts.map((p) => live.find((i) => i.id === p.id));
  const others = live.filter((i) => !stored.includes(i));
  const rows = others.flatMap((i) => i.items);

  const billed = qtyByLine(rows);
  for (const [id, q] of parts.flatMap((p) => [...p.qty])) billed.set(id, (billed.get(id) ?? 0) + q);
  const after = open(billed);
  const last = after < 0.005;

  // goods an invoice did not bill before bring their share of what is left
  const most = parts.map((p) => Math.max(0, p.goods + (p.kept ?? 0)));
  const hand = await handBack(db, live, new Map(parts.map((p, i) => [p.id ?? "", most[i]])));
  const back = parts.map((p) => hand.get(p.id ?? "") ?? 0);
  const now = stored.map((i, n) => roundMoney(num(i?.discount) + back[n]));
  for (const [i, subtotal] of most.entries())
    if (stored[i]?.typedOver)
      assertMoneyInvariantsOrThrow({ subtotal, discount: now[i], total: subtotal - now[i] });
  const fresh = parts.map((p, i) => {
    if (!stored[i]) return p.goods;
    const before = qtyByLine(stored[i].items);
    return value(new Map([...p.qty].map(([id, q]) => [id, q - (before.get(id) ?? 0)])));
  });
  const left = all - sum(live.map(had)) - sum([...hand.values()]);
  const brought = sum(fresh);
  const add = shareByValue(
    last ? left : (left * brought) / (brought + after),
    fresh.map((f, i) => Math.min(f, most[i] - now[i])),
  );
  const fit = now.map((d, i) => roundMoney(Math.min(d + add[i], most[i])));
  // what no longer fits its goods, and the share of goods that left unbilled, goes to the open drafts
  const cuts = now.map((d, i) => Math.max(0, d - most[i]));
  const free = freed(unbilled, sum(add) + sum([...hand.values()]) + after);
  const room = fit.map((d, i) => (stored[i]?.status === InvoiceStatus.DRAFT ? most[i] - d : 0));
  const more = largestFirst(sum(cuts) + free, room);
  const discounts = fit.map((d, i) => roundMoney(d + more[i]));
  const cut = roundMoney(sum(cuts) + free - sum(more));
  const shift = { cut, own: Math.min(cut, free), hand };
  for (const [i, onto] of largestFirst(sum(cuts), room).entries())
    if (stored[i])
      stored[i] = stored[i].typedOver ?? {
        ...stored[i],
        moved: roundMoney(back[i] - cuts[i] + onto),
      };

  const goods = roundMoney(sum(parts.map((p) => p.goods)));
  const taxed = { tax: num(order.tax), subtotal: num(order.subtotal) || 1 };
  const siblings = others.length + parts.length;
  if (!others.length) return { discounts, shift, taxed, siblings, stored };
  // cumulative, so any split adds up to the order's tax; before the cutover the discount does not lower it
  const net = discountModeOf(order) === "PRE_TAX" ? 1 : 0;
  const base = taxed.subtotal - net * all;
  const before = taxed.subtotal - goods - after - net * sum(others.map((i) => num(i.discount)));
  const upTo = (v: number) => (base > 0 ? roundMoney((taxed.tax * v) / base) : 0);
  let tax = roundMoney(upTo(before + goods - net * sum(discounts)) - upTo(before));
  const own = (it: any) => (it.orderItemId ? 0 : num(it.subtotal) * num(it.taxRate));
  const carried = sum(others.map((i) => num(i.taxAmount)));
  const rest = roundMoney(
    taxed.tax - carried + sum(rows.map((it) => num(it.categoryTaxAmount) + roundMoney(own(it)))),
  );
  // a price typed on another invoice, or goods there without their order line: its tax is not the order's for its goods
  const moved = sum(
    rows.map((it) =>
      it.orderItemId || it.productId ? num(it.subtotal) - worth(it.orderItemId, num(it.qty)) : 0,
    ),
  );
  if (last && Math.abs(moved) < 0.015 && rest >= 0) tax = rest;
  return { discounts, shift, taxed: { tax: Math.max(0, tax), subtotal: goods }, siblings, stored };
}

/**
 * The tax of the invoices a rebuild writes. A sent one keeps what it has while its own lines agree; the others share the
 * rest by goods less their own discount, each as `partTax` allows. While the order's discount is not all given, 0.00 reads
 * as its share. `own`: an invoice's lines, and the tax those carry beside the order's.
 */
export function rebuiltTaxes(
  order: any,
  parts: Array<DiscountPart & { draft: any; own: { lines: StoredTaxLine[]; tax: number } }>,
  { discounts, siblings }: { discounts: number[]; siblings: number },
  isTaxExempt: boolean,
): number[] {
  const all = discountModeOf(order) === "PRE_TAX" ? num(order.discountAmount) : 0;
  const perGoods = roundMoney(sum(discounts)) < all ? all / (num(order.subtotal) || 1) : 0;
  const net = parts.map(({ goods }, i) =>
    Math.max(0, goods - (all && (discounts[i] || goods * perGoods))),
  );
  // a returned-check fee bears no tax, whatever rate an old row has
  const lines = parts.map(({ own }) =>
    own.lines.map((l) => (isNsfLine(l as any) ? { ...l, taxRate: 0 } : l)),
  );
  const taxOf = (i: number, tax: number) =>
    partTax(order, lines[i], { tax, discount: discounts[i], isTaxExempt, siblings });
  const taxes = parts.map(({ draft }, i) => {
    const had = num(draft.taxAmount);
    return draft.status !== InvoiceStatus.DRAFT && taxOf(i, had) === had ? had : null;
  });
  const sent = (v: (i: number) => number) => sum(taxes.map((t, i) => (t === null ? 0 : v(i))));
  const rest = {
    tax: Math.max(0, num(order.tax) - sent((i) => num(taxes[i]) - parts[i].own.tax)),
    subtotal: num(order.subtotal) - all - sent((i) => net[i]),
  };
  const open = net.map((v, i) => (taxes[i] === null ? v : 0));
  const shares = allocateOrderRegularTax(rest, open, isTaxExempt);
  return taxes.map((t, i) => t ?? taxOf(i, shares[i] + parts[i].own.tax));
}

/**
 * The tax a new part stores: the order's for its goods while its own lines agree, judged by the tax check itself, so its
 * next edit is never refused. Beside a discount typed on another part they don't: then its own goods less its own discount.
 */
export function partTax(
  order: any,
  storedLines: StoredTaxLine[],
  o: { tax: number; discount: number; isTaxExempt: boolean; siblings: number },
): number {
  const tax = roundMoney(o.tax);
  const { stale, totals } = taxStateOf({
    invoice: { taxAmount: tax, discount: o.discount, order },
    storedLines,
    canRestamp: false,
    isTaxExempt: o.isTaxExempt,
    orderSiblingCount: o.siblings,
    discount: o.discount,
  });
  return stale ? totals.tax : tax;
}

/**
 * The totals of a line edit. On an order's draft a discount the edit leaves alone fits the goods, or has back what was cut:
 * `cut` is what moves then. The order's only invoice, voided ones counted, is refused a cut but by Adjust prices (`alone`).
 */
export async function editedDraftTotals(
  tx: any,
  itemsData: any[],
  invoice: any,
  dto: { discount?: number | null; shippingFee?: number | null },
  isTaxExempt: boolean,
  alone = false,
): Promise<ReturnType<typeof editedItemsTotals> & { cut?: Shift }> {
  const totals = editedItemsTotals(itemsData, invoice, dto, isTaxExempt);
  const { discount, subtotal } = totals;
  const { id, orderId } = invoice;
  const typed = subtotal < 0 || discount !== num(invoice.discount);
  if (typed || !orderId || invoice.status !== InvoiceStatus.DRAFT) return totals;
  const all: any[] = await tx.invoice.findMany({ where: { orderId } });
  const live = all.filter((i) => i.status !== InvoiceStatus.VOID);
  const hand = await handBack(tx, live, new Map([[id, subtotal]]));
  const cut = alone || all.length > 1 ? Math.max(0, roundMoney(discount - subtotal)) : 0;
  if (!cut && !hand.get(id)) return totals;
  const fitted = { ...dto, discount: roundMoney(discount + (hand.get(id) ?? 0) - cut) };
  return { ...editedItemsTotals(itemsData, invoice, fitted, isTaxExempt), cut: { cut, hand } };
}

/**
 * The one History line of an order's draft whose stored discount a save changes; an issued one has its own. `was.moved`: how
 * much of the change a cut took off it (-) or moved onto it (+), its share of the order's discount left out.
 */
export async function auditDiscount(tx: any, was: any, now: any, source?: InvoiceRevisionSource) {
  if (was?.status !== InvoiceStatus.DRAFT || num(was.discount) === num(now.discount)) return;
  await auditRestatement(tx, {
    orderId: was.orderId,
    actor: currentRequestUserId(),
    ...revisionSides(was, was.items, now),
    linesChanged: countLinesChanged(was.items, now.items),
    paid: 0,
    extra: { moved: was.moved, ...(source && { source }) }, // none: a person typed it
  });
}

/** An open draft's figures with this much more discount; null: what typing it there would refuse (its tax, a payment, a credit memo). */
async function withMore(tx: any, draft: any, more: number) {
  try {
    const locked = await loadLockedInvoiceForEdit(tx, draft.id);
    const discount = roundMoney(num(draft.discount) + more);
    const { subtotal: _same, ...figures } = planHeaderOnlyTotals(locked, { discount });
    const change = { money: true, newTotal: figures.total };
    await judgeCutAgainstPaid(tx, locked, figures.total, "DRAFT");
    await assertEditableUnderLock(tx, locked, { mode: "DRAFT" } as IssuedEditCtx, change);
    return figures;
  } catch (err) {
    if (!(err instanceof ConflictException)) throw err;
    return null;
  }
}

/**
 * The order's other open drafts take the cut, the largest first, and hand back what a risen invoice has back. Without a
 * `shift` (the invoice `not` is restored) they give back what they took after its void, up to what is more than the order's
 * discount, and what was moved onto the restored one and is back where it came from comes off it. The void's History line
 * has what each had then; an older line only its time. Returns how much of the cut moved.
 */
export async function shiftDiscount(
  tx: any,
  orderId: string,
  not: string[],
  shift?: Shift,
  source?: InvoiceRevisionSource,
): Promise<number> {
  const gone =
    !shift &&
    (await tx.auditLog.findFirst({
      where: { entityType: "invoice", entityId: not[0], action: "invoice.voided" },
      orderBy: { createdAt: "desc" },
    }));
  if (shift ? shift.cut <= 0 && !shift.hand.size : !gone) return 0;
  const order = await tx.order.findUnique({ where: { id: orderId }, include: { lineItems: true } });
  const all = num(order?.discountAmount);
  const { live, share } = await discountGiven(tx, order);
  const open = (i: any) => num(i.subtotal) - num(i.discount);
  const drafts = live
    .filter((i) => i.status === InvoiceStatus.DRAFT && !(shift && not.includes(i.id)))
    .sort((a, b) => open(b) - open(a) || a.createdAt - b.createdAt);
  const hand = new Map(shift?.hand);
  let less: number[] = [];
  if (!shift) {
    const off = await movedOff(tx, live);
    const had = (i: any) =>
      num(gone.meta.extra?.discounts?.[i.id] ?? (i.createdAt > gone.createdAt ? 0 : i.discount));
    const since = (i: any) => (i.id === not[0] ? 0 : Math.max(0, num(i.discount) - had(i)));
    const its = -off[live.findIndex((i) => i.id === not[0])];
    const twice = Math.max(0, Math.min(its, -sum(off), sum(live.map(since))));
    hand.set(not[0], -twice);
    // a person's own discount on the restored invoice counts only up to its share
    const given = (i: any) =>
      i.id === not[0] ? Math.min(num(i.discount) - twice, share(i)) : num(i.discount);
    less = shareByValue(all > 0 ? sum(live.map(given)) - all : 0, drafts.map(since));
  }
  const { cut = 0, own = 0 } = shift ?? {};
  let left = cut;
  for (const [n, draft] of drafts.entries()) {
    const back = hand.get(draft.id) ?? 0;
    const take = roundMoney(Math.max(0, Math.min(left, open(draft))));
    const more = roundMoney(back + take - (less[n] ?? 0));
    const figures = more && (await withMore(tx, draft, more));
    if (!figures) continue; // the next draft takes it
    const data = { ...figures, pdfUrl: null };
    const include = { items: true };
    const now = await tx.invoice.update({ where: { id: draft.id }, data, include });
    const moved = roundMoney(back + Math.min(take, Math.max(0, left - own)));
    await auditDiscount(tx, { ...draft, moved }, now, source);
    left = roundMoney(left - take);
  }
  return roundMoney(cut - left);
}

/** A line edit on a draft's own page cut its discount to its goods, or gave it back what was cut: the save says so. */
export async function moveCut(tx: any, was: any, now: any, shift?: Shift): Promise<object> {
  if (!shift) return {};
  const back = num(shift.hand.get(was.id));
  const from = back - sum([...shift.hand.values()]);
  await auditDiscount(tx, { ...was, moved: roundMoney(back - shift.cut) }, now, "invoice-edit");
  const moved = await shiftDiscount(tx, was.orderId, [was.id], shift, "invoice-edit");
  const usd = (n: number) => `$${roundMoney(n).toFixed(2)}`;
  const others = moved ? `${usd(moved)} is on` : from >= 0.005 ? `${usd(from)} came off` : "";
  const rest = others && `, and ${others} the order's other invoices`;
  return { notice: `This invoice now has a discount of ${usd(num(now.discount))}${rest}.` };
}
