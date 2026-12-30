import { InvoiceStatus } from "@prisma/client";
import { orderLineTest, roundMoney, unitNameKey } from "@routeflow/pricing";
import { ORDER_LINE_INCLUDE } from "./invoice-line-name";
import { isNsfLine, type NsfLineFacts } from "./nsf-line";
import { REVISION_HEADER_SELECT, REVISION_LINE_SELECT } from "./invoice-audit";
// discount-source: exempt (isPreTaxDoc reads the ORDER's own createdAt (an order has no source); the invoice rows it loads never reach the mode)

/**
 * The pure planning half of `InvoicesService.resyncOrderInvoicesForEdit` (post-delivery order edit
 * → rebuild every linked invoice from the order), extracted verbatim so the service stays under its
 * size ratchet (SA-065). No database access here: the service reads, these decide, the service
 * writes via rebuildSiblingDrafts.
 */

/**
 * The invoice-line fields the resync reads: provenance, the pack snapshot the rebuild keeps
 * (priorUnitsPerBoxMap), and the two `isNsfLine` reads (#2268).
 */
export const RESYNC_ITEM_SELECT = {
  orderItemId: true,
  qty: true, // SA-763r P-3: the revision audit counts changed lines
  subtotal: true,
  unitsPerBox: true,
  systemKind: true,
  description: true,
  priceType: true, // W-2743: MANUAL on a loose row = it was copied from an order line
} as const;

type ResyncItem = NsfLineFacts & {
  orderItemId?: string | null;
  productId?: string | null;
  qty?: unknown;
  subtotal?: unknown;
  priceType?: string | null;
};
type ResyncInvoice = { id: string; status?: string; items?: ResyncItem[] };

/**
 * B1659 PR-K (quick-1430): what the fee rule reads of the order. `lines` are ALL its lines, cancelled ones too. The reach judge and the writer both build it from the SAME post-edit read.
 */
export type KeepFacts = {
  lines: ReadonlyArray<{
    id?: string;
    name?: string | null;
    productId?: string | null;
    status?: string;
    invoicedQty?: unknown;
    subtotal?: unknown;
    order?: { deliveryMutations: ReadonlyArray<unknown> } | null; // `REFUSED_VISIT`
  }>;
  undone?: boolean; // W-2900: an Undo took back the visit, and its records with it
};

const refused = { where: { type: "REFUSED", quantityDelivered: { not: null } }, take: 1 } as const;
/** W-2900: read with those lines: did a visit refuse anything of the order? Its record outlives the line it refused. */
export const REFUSED_VISIT = {
  order: { select: { deliveryMutations: refused } },
} as const;

/**
 * B1659 PR-K: the hand-added fee lines a restate KEEPS (INV-1 (a): they are not order lines): an unlinked, non-NSF line
 * that stands for no order line, when ALL hold. (i) it sits on a DRAFT; (ii) every live custom order line is linked by a
 * line on a live invoice or has a typed row standing for it, or some linked line has invoicedQty > 0 (the save kept the
 * lines, so an unbilled one is new, W-2743); a renamed one where neither holds (B1138) stays loud; (iii) the counts are
 * clean (linked billed qty equals invoicedQty on every live line, and no cancelled line with invoicedQty > 0 lacks a
 * linked line). The discount mode is not read (W-989).
 *
 * W-2743, `standsFor`: a typed DRAFT row stands for a custom order line only while NO linked row bills that line: one
 * row per line, an exact name before one differing only in capitals or outer spaces, the same amount before the first.
 * E.g. a typed "Delivery fee", then "Delivery Fee" is ordered: that row is the line. Typed beside an already billed
 * "Delivery Fee", it is a second charge. Before delivery this covers exact names too; after delivery a row carrying a
 * line's exact name is read by `orderLineTest` as before.
 *
 * A MANUAL row is never a fee: the order writers store every unlisted line MANUAL and the invoice writers never give a
 * typed row that type, so a loose one is what a removed order line left behind (void, order edit, un-void).
 */
function feeRule(invoices: ResyncInvoice[], facts: KeepFacts, beforeDelivery: boolean) {
  const live = facts.lines.filter((l) => l.status !== "CANCELLED");
  const isOrderLine = orderLineTest(live);
  const billed = new Map<string, number>();
  const typed = new Set<ResyncItem>();
  for (const inv of invoices)
    for (const it of inv.items ?? []) {
      if (it.orderItemId)
        billed.set(it.orderItemId, (billed.get(it.orderItemId) ?? 0) + Number(it.qty ?? 0));
      else if (inv.status === InvoiceStatus.DRAFT && !it.productId && !isNsfLine(it)) {
        if (beforeDelivery || !isOrderLine(it)) typed.add(it); // W-2743: the rows that may stand for a line
      }
    }

  const standsFor = new Map<ResyncItem, string>();
  const stoodFor = new Set<string>();
  for (const key of [(s: string) => s, unitNameKey])
    for (const l of live) {
      if (l.productId || !l.id || !l.name || billed.has(l.id) || stoodFor.has(l.id)) continue;
      const named = [...typed].filter((it) => key(it.description ?? "") === key(l.name as string));
      const copies = named.filter((it) => it.priceType === "MANUAL"); // the line's own row beats a typed twin
      const hits = copies.length ? copies : named;
      const amount = roundMoney(Number(l.subtotal));
      const hit = hits.find((it) => roundMoney(Number(it.subtotal)) === amount) ?? hits[0];
      if (!hit) continue;
      typed.delete(hit);
      standsFor.set(hit, l.id);
      stoodFor.add(l.id);
    }

  const survived =
    facts.undone ||
    facts.lines.some((l) => l.order?.deliveryMutations.length) || // W-2900: a visit emptied the draft
    facts.lines.some((l) => billed.has(l.id ?? "") && Number(l.invoicedQty ?? 0) > 0);
  const clean =
    (survived ||
      live.every((l) => l.productId || billed.has(l.id ?? "") || stoodFor.has(l.id ?? ""))) &&
    live.every(
      (l) => Math.abs((billed.get(l.id ?? "") ?? 0) - Number(l.invoicedQty ?? 0)) <= 0.001,
    ) &&
    facts.lines.every(
      (l) =>
        l.status !== "CANCELLED" || !(Number(l.invoicedQty ?? 0) > 0) || billed.has(l.id ?? ""),
    );
  const kept = (it: ResyncItem, inv: ResyncInvoice) =>
    clean &&
    inv.status === InvoiceStatus.DRAFT &&
    !it.orderItemId &&
    !isNsfLine(it) &&
    it.priceType !== "MANUAL" &&
    !standsFor.has(it) &&
    (beforeDelivery ? !it.productId : !isOrderLine(it));
  return { kept, standsFor };
}

export function keptFeeLines(
  invoices: ResyncInvoice[],
  facts?: KeepFacts,
  beforeDelivery = false,
): (it: ResyncItem, inv: ResyncInvoice) => boolean {
  return facts ? feeRule(invoices, facts, beforeDelivery).kept : () => false;
}

/**
 * Map each order line → the ONE invoice that already bills it, or null when the partition is
 * unclean and the resync must bail:
 * - a provenance-less (manual/freeform) line: we can't prove which order line it bills, so we
 *   can't safely rebuild it;
 * - a line shared by two invoices (double-bill risk).
 *
 * #2268: a system NSF fee line (`isNsfLine`, the shared predicate) is NOT an order line and never
 * makes the partition unclean. It is skipped here, and `rebuildSiblingDrafts` keeps the same row
 * untouched (`keptLines`, #2242), adding its fee to the rebuilt subtotal and total outside
 * the tax. Before this, one bounced check froze the invoice against every later order edit.
 */
export function partitionInvoiceLines(
  invoices: ResyncInvoice[],
  facts?: KeepFacts,
): Map<string, string> | null {
  // B1659 PR-K: a vouched hand-added fee is no order line either
  const { kept, standsFor } = facts
    ? feeRule(invoices, facts, false)
    : { kept: () => false, standsFor: new Map<ResyncItem, string>() };
  const orderLines = (i: ResyncInvoice) =>
    (i.items ?? []).filter((it) => !isNsfLine(it) && !kept(it, i));
  const lineOf = (it: ResyncItem) => it.orderItemId ?? standsFor.get(it); // W-2743: it is rebuilt as that line
  if (invoices.some((i) => orderLines(i).some((it) => !lineOf(it)))) return null;

  const invoiceByLine = new Map<string, string>();
  for (const inv of invoices) {
    for (const it of orderLines(inv)) {
      const oid = lineOf(it) as string;
      if (invoiceByLine.has(oid)) return null; // shared → unclean
      invoiceByLine.set(oid, inv.id);
    }
  }
  return invoiceByLine;
}

/**
 * Pair every invoice with the order lines it should bill after the edit.
 * - A line already billed keeps its invoice (`invoiceByLine`).
 * - A NEW (unprovenanced) line attaches to the invoice that already bills its regulated category
 *   ("" = standard), so a SEPARATE_INVOICE split keeps regulated lines on their -R# sibling
 *   instead of co-mingling onto the base. A category billed by two invoices is ambiguous, so its
 *   new lines fall back to the primary.
 * - Primary = the sole open pending mirror (DRAFT, no delivery batch) if present, else the earliest
 *   invoice. For a single-invoice order that is simply that invoice, so it bills every line.
 */
export function planResyncPairs(
  invoices: Array<{ id: string; status: InvoiceStatus; deliveryBatchId?: string | null }>,
  lineItems: Array<{ id: string; trackedCategoryId?: string | null }>,
  invoiceByLine: Map<string, string>,
): Array<{ draft: any; lines: any[] }> {
  const primaryId =
    invoices.find((i) => i.status === InvoiceStatus.DRAFT && i.deliveryBatchId == null)?.id ??
    invoices[0].id;

  const categoryOwner = new Map<string, string>();
  const categoryAmbiguous = new Set<string>();
  for (const li of lineItems) {
    const owner = invoiceByLine.get(li.id);
    if (!owner) continue; // unprovenanced line — nothing to map from yet
    const cat = li.trackedCategoryId ?? "";
    const prev = categoryOwner.get(cat);
    if (prev === undefined) categoryOwner.set(cat, owner);
    else if (prev !== owner) categoryAmbiguous.add(cat);
  }

  const linesByInvoice = new Map<string, any[]>();
  for (const inv of invoices) linesByInvoice.set(inv.id, []);
  for (const li of lineItems) {
    const cat = li.trackedCategoryId ?? "";
    const invId =
      invoiceByLine.get(li.id) ??
      (categoryAmbiguous.has(cat) ? undefined : categoryOwner.get(cat)) ??
      primaryId;
    linesByInvoice.get(invId)!.push(li);
  }
  return invoices.map((inv) => ({ draft: inv, lines: linesByInvoice.get(inv.id) ?? [] }));
}

/** Does this invoice bill other pieces or another amount than its order lines now have? */
function isBehind({ draft, lines }: { draft: any; lines: any[] }): boolean {
  const billed = (draft.items ?? []).filter((it: any) => it.orderItemId);
  const sum = (rows: any[], of: string) => rows.reduce((t, r) => t + Number(r[of]), 0);
  return ["qty", "subtotal"].some((of) => Math.abs(sum(billed, of) - sum(lines, of)) > 0.005);
}

/**
 * The reads of a post-delivery re-sync (moved out of `InvoicesService.resyncOrderInvoicesForEdit`, SA-763r
 * P-3, so the overpay judge's projection and the writer plan from ONE read): the order's live invoices
 * with the lines they bill and the payments they carry, the order with its live lines, and the planned
 * (invoice, lines) pairs. NULL when there is nothing to re-sync or the partition is unclean (the writer bails).
 * The caller holds the SA-760 R-1 locks.
 */
export async function loadResyncInputs(
  db: any,
  orderId: string,
  written?: string, // W-3086: leave out this invoice ("": none), and the others that already match
): Promise<{ order: any; pairs: Array<{ draft: any; lines: any[]; feeIds: string[] }> } | null> {
  const invoices = await db.invoice.findMany({
    // discount-source: exempt (the mode comes from the ORDER (orderMode), never an invoice row)
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    // invoiceNumber tiebreak: split siblings share a createdAt (one tx timestamp),
    // so createdAt alone is non-deterministic for picking the primary/base.
    orderBy: [{ createdAt: "asc" }, { invoiceNumber: "asc" }],
    select: {
      ...REVISION_HEADER_SELECT, // IF-2b: the order-edit revision row's `before`
      id: true,
      invoiceNumber: true,
      status: true,
      total: true,
      deliveryBatchId: true,
      discount: true,
      shippingFee: true,
      dueDate: true,
      items: { select: { ...RESYNC_ITEM_SELECT, ...REVISION_LINE_SELECT } }, // #2268: + the NSF-line reads
      payments: { select: { amount: true, status: true, method: true } },
    },
  });
  if (invoices.length === 0) return null;
  // B1659 PR-K: the order's lines (cancelled ones too) are read BEFORE the partition only when an invoice holds a loose
  // (unlinked, non-NSF) line the fee rule must vouch for; the reach judge reads the same facts in the same transaction.
  const readOrder = () =>
    db.order.findUnique({
      where: { id: orderId },
      include: { lineItems: { include: { ...ORDER_LINE_INCLUDE, ...REFUSED_VISIT } } },
    });
  const loose = invoices.some((i: any) =>
    (i.items ?? []).some((it: any) => !it.orderItemId && !isNsfLine(it)),
  );
  let all = loose ? await readOrder() : null;
  if (loose && !all) return null;
  const facts: KeepFacts | undefined = all && { lines: all.lineItems };
  // Partition lines to invoices; null = unclean (untracked or shared line) -> bail.
  const invoiceByLine = partitionInvoiceLines(invoices, facts);
  if (!invoiceByLine) return null;
  all ??= await readOrder();
  if (!all) return null;
  const order = { ...all, lineItems: all.lineItems.filter((l: any) => l.status !== "CANCELLED") };
  const kept = keptFeeLines(invoices, facts);
  const feeIdsOf = (inv: any): string[] =>
    (inv.items ?? []).filter((it: any) => kept(it, inv)).map((it: any) => it.id);
  const pairs = planResyncPairs(invoices, order.lineItems, invoiceByLine).filter(
    (p) => written === undefined || (p.draft.id !== written && isBehind(p)),
  );
  return { order, pairs: pairs.map((p) => ({ ...p, feeIds: feeIdsOf(p.draft) })) };
}

type ResyncInputs = NonNullable<Awaited<ReturnType<typeof loadResyncInputs>>>;

/**
 * What the re-sync will bill per invoice, for the order edit's judge; null when it can't run. W-2783: with `written` the
 * invoices the re-sync leaves out stand at their stored total, with the lines a whole re-sync gives them, for the credit floor.
 */
export async function planResync(
  db: any,
  orderId: string,
  written: string | undefined,
  plan: (from: ResyncInputs) => Promise<any[]>,
): Promise<Array<{
  invoiceId: string;
  projectedTotal: number;
  lines?: any[];
  given?: number;
}> | null> {
  const loaded = await loadResyncInputs(db, orderId, written);
  if (!loaded) return null;
  const { pairs } = loaded;
  const planned = (await plan(loaded)).map((p) => ({
    invoiceId: p.id,
    projectedTotal: p.total,
    lines: p.lines, // B1595: the floor's lines
    given: p.given,
  }));
  const whole = written === undefined ? null : await loadResyncInputs(db, orderId);
  if (!whole) return planned;
  const lines = new Map((await plan(whole)).map((p) => [p.id, p.lines]));
  const left = whole.pairs.filter((w) => !pairs.some((p) => p.draft.id === w.draft.id));
  return [
    ...left.map(({ draft }) => ({
      invoiceId: draft.id,
      projectedTotal: Number(draft.total),
      lines: lines.get(draft.id),
    })),
    ...planned,
  ];
}

/** W-2846: `lines` with what a loose invoice row stands for counted as billed, by the rebuild's own pairing. */
export async function countStanding<T extends Omit<KeepFacts["lines"][number], "status">>(
  db: any,
  orderId: string,
  lines: ReadonlyArray<T>,
): Promise<ReadonlyArray<T>> {
  if (lines.every((l) => l.productId || !l.name)) return lines;
  const live = await db.invoice.findMany({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    select: { id: true, items: { select: { ...RESYNC_ITEM_SELECT, productId: true } } },
  });
  const drafts = live.map((i: ResyncInvoice) => ({ ...i, status: InvoiceStatus.DRAFT }));
  const rows = new Map([...feeRule(drafts, { lines }, true).standsFor].map(([r, id]) => [id, r]));
  return lines.map((l) => {
    const row = rows.get(l.id ?? "");
    return row ? { ...l, invoicedQty: Number(row.qty) } : l;
  });
}

/**
 * B1659 PR-K: the fee rows of the order's DRAFTS (its sole one, or every sibling of a split: the counts are the order's)
 * the pre-delivery reconcile (B1661) keeps, by the SAME rule and facts as the partition above (rule (i) to (iii), with
 * `standsFor` read as before delivery); empty when nothing vouches for them. Every invoice given is about to be rebuilt,
 * so rule (i) counts it as a DRAFT whatever its status: an issued deposit mirror keeps its fee too (W-2743).
 */
export async function handFeeIds(
  db: any,
  order: any,
  ...drafts: Array<{ id: string }>
): Promise<string[]> {
  const items = await db.invoiceItem.findMany({
    where: { invoiceId: { in: drafts.map((d) => d.id) } },
    select: {
      id: true,
      invoiceId: true,
      orderItemId: true,
      productId: true,
      qty: true,
      subtotal: true,
      systemKind: true,
      description: true,
      priceType: true,
    },
  });
  const lines = await db.orderItem.findMany({
    where: { orderId: order.id },
    include: REFUSED_VISIT,
  });
  const invoices = drafts.map(({ id }) => ({
    id,
    status: InvoiceStatus.DRAFT,
    items: items.filter((it: any) => it.invoiceId === id),
  }));
  const kept = keptFeeLines(invoices, { lines }, true);
  return invoices.flatMap((inv) =>
    inv.items.filter((it: any) => kept(it, inv)).map((it: any) => it.id),
  );
}

/**
 * W-2757: what a DELIVERY rebuild keeps on the invoices it rebuilds. `feeIds`: the returned-check rows, and the
 * hand-added fees `keptFeeLines` vouches for over ALL the order's live invoices (never the drafts alone: a finalized
 * sibling's billed lines count too). `orderRows`: the same invoices without those rows, for the partition check. The
 * rule reads every invoice as DRAFT here, a SENT sibling too (W-2836).
 * Nothing is read unless an invoice holds an unlinked row. A row named almost like an unlisted line is never kept
 * (R-4511).
 */
export async function deliveryKeptRows<
  T extends {
    id: string;
    status: InvoiceStatus;
    items?: Array<{ orderItemId?: string | null }>;
  },
>(db: any, orderId: string, invoices: T[], undone: boolean) {
  // Any live invoice, the rebuilt ones or not (W-2836): a kept row on a SENT sibling must not stop the rebuild.
  const loose = (i: T) => (i.items ?? []).some((it) => !it.orderItemId);
  if (!invoices.some(loose)) return { feeIds: [] as string[], orderRows: invoices };
  const rows: Array<ResyncItem & { id: string; invoiceId: string }> = await db.invoiceItem.findMany(
    {
      where: { invoiceId: { in: invoices.map((i) => i.id) } },
      select: { ...RESYNC_ITEM_SELECT, id: true, invoiceId: true, productId: true },
    },
  );
  const lines = await db.orderItem.findMany({ where: { orderId }, include: REFUSED_VISIT }); // ALL lines, cancelled ones too (`KeepFacts`)
  const full = invoices.map((i) => ({
    id: i.id,
    status: InvoiceStatus.DRAFT, // the fee rule reads typed rows on any invoice here
    items: rows.filter((r) => r.invoiceId === i.id),
  }));
  const vouched = keptFeeLines(full, { lines, undone });
  // R-4511: a row named almost like an unlisted line may be that line's own; keeping it freezes the draft later.
  const unlisted = lines.filter((l: any) => l.status !== "CANCELLED" && !l.productId && l.name);
  const twins = new Set(unlisted.map((l: any) => unitNameKey(l.name)));
  const charge = (it: ResyncItem, inv: ResyncInvoice) =>
    vouched(it, inv) && !twins.has(unitNameKey(it.description ?? ""));
  const feeIds: string[] = [];
  const orderRows = full.map((inv, n) => ({
    ...invoices[n],
    items: inv.items.filter((it) => {
      const kept = isNsfLine(it) || charge(it, inv);
      if (kept) feeIds.push(it.id);
      return !kept;
    }),
  }));
  return { feeIds, orderRows };
}

/** The order's shipping no other invoice of it carries (void ones carry nothing), never below 0 (R-4512). */
export async function shippingLeft(
  db: any,
  order: { id: string; shippingFee?: unknown },
  rebuiltIds: string[],
): Promise<number> {
  const fee = roundMoney(Number(order.shippingFee ?? 0));
  if (fee <= 0) return 0;
  const elsewhere = await db.invoice.aggregate({
    where: { orderId: order.id, status: { not: InvoiceStatus.VOID }, id: { notIn: rebuiltIds } },
    _sum: { shippingFee: true },
  });
  return Math.max(0, roundMoney(fee - Number(elsewhere._sum.shippingFee ?? 0)));
}

/** W-3591: an un-voided invoice doesn't bring back shipping that another invoice of the order carries now. */
export async function shippingOnce(db: any, restored: any): Promise<any> {
  const own = Number(restored.shippingFee);
  if (!restored.orderId || !(own > 0)) return restored;
  const others = { orderId: restored.orderId, id: { not: restored.id }, shippingFee: { gt: 0 } };
  if (!(await db.invoice.count({ where: { ...others, status: { not: "VOID" } } }))) return restored;
  const order = await db.order.findUniqueOrThrow({ where: { id: restored.orderId } });
  const shippingFee = Math.min(own, await shippingLeft(db, order, [restored.id]));
  const total = roundMoney(Number(restored.total) - own + shippingFee);
  return db.invoice.update({ where: { id: restored.id }, data: { shippingFee, total } });
}
