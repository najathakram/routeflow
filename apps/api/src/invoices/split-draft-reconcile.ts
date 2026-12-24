import { InvoiceStatus } from "@prisma/client";
import { orderLineTest, roundMoney } from "@routeflow/pricing";
import { isPostDeliveryOrderStatus } from "../common/terminal-order-statuses";
import { QTY_EPSILON } from "../orders/merge-idempotency";
import { groupOrderLinesForInvoicing } from "./invoice-line-groups";
import { ORDER_LINE_INCLUDE } from "./invoice-line-name";
import { sameAxis } from "./kept-invoice-lines";
import { creditByLineOf, creditRefusalOf, cutsOf } from "./invoice-edit-policy";
import { isOpenOrderDraft } from "./invoice-partition";
import { handFeeIds, loadResyncInputs } from "./resync-plan";

/**
 * Extracted verbatim from InvoicesService (SA-760 R-1 / SA-763r P-3: invoices.service.ts is held under its
 * size-ratchet ceiling). `deps` are the service's own methods. The caller (reconcileOrderDraftInvoice's
 * locked body) already holds the Order row and the order's invoices (SA-760 R-1).
 */
export interface SplitReconcileDeps {
  groupOrderLinesForInvoicing(
    items: Array<{ li: any; remainingQty: number }>,
    db: any,
  ): Promise<Array<{ trackedCategoryId: string | null; category: any; items: any[] }>>;
  rebuildSiblingDrafts(
    order: any,
    pairs: Array<{ draft: any; lines: any[]; feeIds: string[] }>,
    basis: "order" | "delivered",
    db: any,
    opts?: { preserveStatus?: boolean; planOnly?: boolean },
  ): Promise<any[]>;
}

/**
 * Sibling-aware "order"/"delivered"-basis rebuild for a regulated SEPARATE_INVOICE
 * order whose createSplitInvoices left it with base + -R# open DRAFTs. Partitions the
 * CURRENT (non-cancelled) order lines by category (groupOrderLinesForInvoicing — so an
 * edit that added/removed lines still rebuilds each sibling from its own CURRENT lines,
 * which provenance can't) and rebuilds each draft from only its group. Returns the
 * updated invoices, or NULL when this isn't a clean split it can safely handle (a
 * single draft, a finalized invoice already billing part of the order, a group/draft
 * count mismatch, or an ambiguous category match) — the caller then falls back to the
 * legacy single-draft rebuild.
 *
 * W-2667: on the order basis, a caller that knows the order was fully billed before its edit passes
 * `shortDraftIsPartial: false`; drafts split by hand then follow the order too (`handSplitPlan`).
 */
export async function reconcileSplitOrderDrafts(
  deps: SplitReconcileDeps,
  orderId: string,
  opts: { basis: "order" | "delivered"; shortDraftIsPartial?: boolean; planOnly?: boolean },
  db: any,
): Promise<any[] | null> {
  const { basis } = opts;
  const split = await splitDraftPairs(deps, orderId, db);
  let plan: { order: any; pairs: Array<{ draft: any; lines: any[]; feeIds: string[] }> } | null =
    null;
  if (split) {
    const feeIds = await handFeeIds(db, split.order, ...split.pairs.map((p) => p.draft)); // a hand-added fee stays on its draft (the writer takes each draft's own)
    plan = { order: split.order, pairs: split.pairs.map((p) => ({ ...p, feeIds })) };
  } else if (basis === "order" && opts.shortDraftIsPartial === false) {
    plan = await followingPlan(deps, orderId, db);
  }
  if (!plan) return null;
  if (opts.planOnly) {
    const planned = await deps.rebuildSiblingDrafts(plan.order, plan.pairs, basis, db, opts);
    return draftsThatFollow(db, orderId, planned, (p) => ({ ...p, invoiceId: p.id }));
  }
  const rebuilt = await deps.rebuildSiblingDrafts(plan.order, plan.pairs, basis, db);
  // a line taken off is billed by no draft now: left as it was, its count would read as unclean on the next rebuild
  await db.orderItem.updateMany({
    where: { orderId, status: "CANCELLED", invoicedQty: { not: 0 } },
    data: { invoicedQty: 0 },
  });
  // a held draft: not a full rebuild, so the price follow still runs
  const short = rebuilt.length < plan.pairs.length && (await handSplitDrafts(db, orderId));
  return short ? null : rebuilt;
}

/** The split's drafts, each with the current order lines it bills; NULL as above. Reads only (the mirror door asks it too). */
export async function splitDraftPairs(
  deps: Pick<SplitReconcileDeps, "groupOrderLinesForInvoicing">,
  orderId: string,
  db: any,
): Promise<{ order: any; pairs: Array<{ draft: any; lines: any[] }> } | null> {
  const invoices = await db.invoice.findMany({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      status: true,
      deliveryBatchId: true,
      discount: true,
      shippingFee: true,
      items: { select: { orderItemId: true, trackedCategoryId: true, unitsPerBox: true } },
    },
  });
  const drafts = invoices.filter(
    (i: any) => i.status === InvoiceStatus.DRAFT && i.deliveryBatchId == null,
  );
  if (drafts.length <= 1) return null; // single-group → legacy path (byte-identical)
  // A finalized / delivery-batch invoice already bills part of the order; a full
  // rebuild across the drafts would double-count it. Bail to the legacy path.
  if (invoices.length !== drafts.length) return null;

  const order = await db.order.findUnique({
    where: { id: orderId },
    include: {
      lineItems: { where: { status: { not: "CANCELLED" } }, include: ORDER_LINE_INCLUDE },
    },
  });
  if (!order) return null;

  // Partition CURRENT lines by category (mirrors createSplitInvoices) — each line lands
  // in exactly one group.
  const groups = await deps.groupOrderLinesForInvoicing(
    order.lineItems.map((li: any) => ({ li, remainingQty: 1 })),
    db,
  );
  if (groups.length !== drafts.length) return null;

  // Match each group to its draft by the SEPARATE_INVOICE category snapshot on the
  // draft's items (standard group → the base draft with no such category).
  const sepCatIds = new Set(groups.map((g) => g.trackedCategoryId).filter(Boolean));
  const draftCategory = (d: any): string | null | undefined => {
    const cats = new Set<string>(
      (d.items ?? [])
        .map((it: any) => it.trackedCategoryId)
        .filter((c: any) => c && sepCatIds.has(c)),
    );
    if (cats.size > 1) return undefined; // ambiguous — a draft with two SEPARATE cats
    return cats.size === 1 ? [...cats][0] : null; // null → standard/base draft
  };
  const draftByCat = new Map<string | null, any>();
  for (const d of drafts) {
    const c = draftCategory(d);
    if (c === undefined || draftByCat.has(c)) return null; // ambiguous / duplicate
    draftByCat.set(c, d);
  }
  const pairs: Array<{ draft: any; lines: any[] }> = [];
  for (const g of groups) {
    const d = draftByCat.get(g.trackedCategoryId ?? null);
    if (!d) return null; // a group with no matching draft
    pairs.push({ draft: d, lines: g.items.map((x: any) => x.li) });
  }

  return { order, pairs };
}

// Kept below splitDraftPairs: the B736 pin reads the first invoice query in this file.
/** For a reader that only asks how the order groups: no writer, no warning. */
export const readOnlySplitDeps: Pick<SplitReconcileDeps, "groupOrderLinesForInvoicing"> = {
  groupOrderLinesForInvoicing: (items, db) =>
    groupOrderLinesForInvoicing(items, db, () => undefined),
};

/** Two or more live invoices, all open drafts (`sentToo`: after delivery some may be sent), with rows; NULL: not that. */
async function openDrafts(db: any, orderId: string, sentToo = false): Promise<any[] | null> {
  const invoices = await db.invoice.findMany({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    select: {
      id: true,
      status: true,
      deliveryBatchId: true,
      items: {
        select: { id: true, orderItemId: true, productId: true, trackedCategoryId: true },
      },
    },
  });
  if (invoices.length < 2) return null;
  if (invoices.every(isOpenOrderDraft)) return invoices;
  if (!sentToo || invoices.some((i: any) => i.deliveryBatchId != null)) return null;
  const order = await db.order.findUnique({ where: { id: orderId }, select: { status: true } });
  return order?.status === "DELIVERED" ? invoices : null;
}

/** Does a live credit memo or return take from one of these (the floor's own reader)? */
async function anyCredit(db: any, invoices: any[]) {
  for (const invoice of invoices) {
    const lineIds = invoice.items.map((line: { id: string }) => line.id);
    const credit = await creditByLineOf(db, invoice.id, lineIds);
    if (credit.uncitedCredit || Object.keys(credit.creditByLine ?? {}).length) return true;
  }
  return false;
}

/**
 * W-2667: open drafts split by hand: no line or product on two of them (that is part billing), and no category split
 * (its own rule). No save and no delivery is refused over them.
 */
export async function handSplitDrafts(db: any, orderId: string, sentToo = false) {
  const invoices = await openDrafts(db, orderId, sentToo);
  if (!invoices) return false;
  const holder = new Map<string, string>();
  for (const invoice of invoices)
    for (const row of invoice.items) {
      const key = row.orderItemId ?? row.productId;
      if (key && (holder.get(key) ?? invoice.id) !== invoice.id) return false;
      if (key) holder.set(key, invoice.id);
    }
  const items = invoices.flatMap((i: any) => i.items.map((li: any) => ({ li, remainingQty: 1 })));
  return (await readOnlySplitDeps.groupOrderLinesForInvoicing(items, db)).length <= 1;
}

/**
 * The planned hand-split drafts a writer may write: a draft with a credit on it takes the floor's own test, a cut at or
 * above what was credited passes for every role, and a memo naming no line counts on the total alone; any other follows.
 * `lines` is the writer's own plan; a row it names no figures for keeps its own.
 */
export async function draftsThatFollow<T>(
  db: any,
  orderId: string,
  planned: T[],
  of: (p: T) => { invoiceId: string; total: number; lines: any[] },
): Promise<T[]> {
  const drafts = planned.length ? await openDrafts(db, orderId, true) : null;
  // only a draft with a credit can stay
  if (!drafts || !(await anyCredit(db, drafts)) || !(await handSplitDrafts(db, orderId, true)))
    return planned;
  const follow: T[] = [];
  for (const one of planned) {
    const next = of(one);
    const stored = await db.invoice.findUnique({
      where: { id: next.invoiceId },
      select: { total: true, items: { include: { product: { select: { unitsPerBox: true } } } } },
    });
    const byKey = new Map<string, any>();
    for (const l of next.lines) byKey.set(l.orderItemId ?? l.id, l);
    const changes = stored.items.map((row: any) => {
      const to = byKey.get(row.orderItemId) ?? byKey.get(row.id);
      const gone = !to && !!(row.orderItemId ?? row.productId); // a fee stays
      return [
        row.id,
        {
          qty: gone ? 0 : Number(to?.qty ?? row.qty),
          subtotal: gone ? 0 : Number(to?.subtotal ?? row.subtotal),
          productChanged: false,
          unitChanged: !!to?.productId && !sameAxis(row, to), // the writer refuses a credited row's unit
        },
      ];
    });
    const falls = roundMoney(next.total) < roundMoney(Number(stored.total));
    const change = {
      money: true,
      lineChanges: cutsOf(stored.items, Object.fromEntries(changes)),
      totalFalls: falls,
      newTotal: next.total,
    };
    const ids = stored.items.map((row: any) => row.id);
    const credit = await creditByLineOf(db, next.invoiceId, ids);
    const open = drafts.some((d) => d.id === next.invoiceId && isOpenOrderDraft(d));
    if (!open || !creditRefusalOf({ ...credit, uncitedCredit: false }, change, false))
      follow.push(one);
  }
  return follow;
}

const isLinked = (row: { orderItemId?: string | null }) => !!row.orderItemId;

/** The after-delivery partition of hand-split drafts; NULL when it isn't clean (a line on two drafts, an unlinked row). */
async function handSplitPlan(
  deps: Pick<SplitReconcileDeps, "groupOrderLinesForInvoicing">,
  orderId: string,
  db: any,
) {
  const plan = await resyncInputs(db, orderId);
  // a draft with rows and no linked one (a full-list save dropped them) would have them kept as hand-added fees
  if (!plan?.pairs.every(({ draft: { items } }) => !items.length || items.some(isLinked)))
    return null;
  const groups = await deps.groupOrderLinesForInvoicing(
    plan.order.lineItems.map((li: any) => ({ li, remainingQty: 1 })),
    db,
  );
  return groups.length > 1 ? null : plan; // a category split keeps its own rule
}

/**
 * `loadResyncInputs`, and once more without the rows a full list left on a draft under a credit memo, when those stop it:
 * the memo holds it still, or did (its goods were ordered again, the memo was voided). A draft no longer held loses them
 * only while the invoice page is shut (`resolvePendingMirror`): once it opens, staff may have typed such a row.
 */
export async function resyncInputs(db: any, orderId: string) {
  const loaded = await loadResyncInputs(db, orderId);
  if (loaded) return loaded;
  const { held, behind } = await leftDrafts(db, orderId);
  const order = behind.length ? await db.order.findUnique({ where: { id: orderId } }) : null;
  const pageShut =
    order &&
    !isPostDeliveryOrderStatus(order.status) &&
    order.status !== "PARTIALLY_DELIVERED" &&
    !(order.status === "OUT_FOR_DELIVERY" && order.fulfillPath === "SHIP");
  const memos = pageShut // voided ones too
    ? await db.creditNote.findMany({ where: { invoiceId: { in: behind } } })
    : [];
  const left = [...held, ...memos.map((m: any): string => m.invoiceId)];
  return left.length ? loadResyncInputs(db, orderId, left) : null;
}

/** The writer's own planned drafts, minus those a credit holds. */
export async function writableOf(db: any, orderId: string, perDraft: any[]) {
  return draftsThatFollow(db, orderId, perDraft, (pd) => ({
    invoiceId: pd.draft.id,
    total: pd.total,
    lines: pd.itemsData,
  }));
}

/** W-2667: the hand-split drafts' rebuild, NULL: they stay as they are. */
export async function followingPlan(deps: SplitReconcileDeps, orderId: string, db: any) {
  return (await openDrafts(db, orderId)) ? handSplitPlan(deps, orderId, db) : null;
}

/**
 * W-2667: nothing rebuilt the part drafts. The ones holding a row the saved order no longer matches, oldest first.
 * `billedBefore`: the order was fully billed before the edit, so a draft that now bills less is out of step too.
 * `handOver`: a draft of hand-added fees alone goes out, and a sibling may be sent already.
 */
export async function staleDraftsOf(
  db: any,
  orderId: string,
  billedBefore: boolean,
  handOver = false,
): Promise<string[]> {
  const invoices = await db.invoice.findMany({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      status: true,
      deliveryBatchId: true,
      items: {
        select: {
          id: true,
          orderItemId: true,
          productId: true,
          qty: true,
          subtotal: true,
          description: true,
        },
      },
    },
  });
  if (invoices.length < 2 || !(handOver || invoices.every(isOpenOrderDraft))) return [];
  const lines = await db.orderItem.findMany({
    where: { orderId },
    select: {
      id: true,
      productId: true,
      name: true,
      status: true,
      qty: true,
      subtotal: true,
    },
  });
  const live = lines.filter((l: any) => l.status !== "CANCELLED");
  const byId = new Map<string, any>(live.map((l: any) => [l.id, l]));
  const isOrderLine = orderLineTest(live);
  const held = await anyCredit(db, invoices); // a draft under a credit may have been left behind
  const billed = new Map<string, number>();
  for (const it of invoices.flatMap((i: any) => i.items))
    billed.set(it.orderItemId, (billed.get(it.orderItemId) ?? 0) + Number(it.qty));
  const stale = (it: any) => {
    if (!it.orderItemId) return isOrderLine(it);
    const line = byId.get(it.orderItemId);
    if (!line || line.productId !== it.productId) return true;
    // a held draft: does the row bill what the order line bills for the same quantity, in whatever unit?
    const due = (Number(line.subtotal) * Number(it.qty)) / Number(line.qty);
    if (held && Number(it.subtotal) > due + 0.01) return true;
    const over = billed.get(it.orderItemId)! - Number(line.qty);
    return over > QTY_EPSILON || (billedBefore && over < -QTY_EPSILON);
  };
  const left = (i: any) =>
    (!handOver && i.items.length && !i.items.some(isLinked)) || i.items.some(stale);
  return invoices.filter((i: any) => isOpenOrderDraft(i) && left(i)).map((i: any) => i.id);
}

/**
 * W-2667: the hand-split drafts the order has moved away from. `held`: a credit covers more than the order still bills on
 * it (the writers' own test), so a hand-over or a Send leaves it out. `behind`: nothing holds it, a rebuild is due.
 */
export async function leftDrafts(db: any, orderId: string) {
  const stale = (await handSplitDrafts(db, orderId, true))
    ? await staleDraftsOf(db, orderId, false, true)
    : [];
  if (!stale.length) return { held: stale, behind: stale };
  const lines = await db.orderItem.findMany({ where: { orderId, status: { not: "CANCELLED" } } });
  const drafts = await db.invoice.findMany({
    where: { id: { in: stale } },
    include: { items: { include: { product: { select: { unitsPerBox: true } } } } },
  });
  // what the order still bills of each row; in another unit the money alone is compared
  const due = (row: any) => {
    const line = lines.find((l: any) => l.id === row.orderItemId && l.productId === row.productId);
    if (!line) return row.orderItemId || row.productId ? { id: row.id, qty: 0, subtotal: 0 } : row;
    const same = sameAxis(row, line);
    const share = same ? Math.min(1, Number(row.qty) / Number(line.qty)) : 1;
    const qty = same ? Number(line.qty) * share : row.qty;
    return { id: row.id, qty, subtotal: Number(line.subtotal) * share };
  };
  const sum = (rows: any[]) => rows.reduce((n, r) => n + Number(r.subtotal), 0);
  const free = await draftsThatFollow(db, orderId, drafts, (d: any) => {
    const rows = d.items.map(due);
    const fee = Number(d.shippingFee ?? 0);
    const total = fee + ((Number(d.total) - fee) * sum(rows)) / (sum(d.items) || 1); // tax and discount go with the goods
    return { invoiceId: d.id, total, lines: rows };
  });
  const behind = free.map((d: any): string => d.id);
  return { held: stale.filter((id) => !behind.includes(id)), behind };
}

/** W-2667: the drafts a credit holds; the others go out. */
export const heldDrafts = async (db: any, orderId: string) => (await leftDrafts(db, orderId)).held;
