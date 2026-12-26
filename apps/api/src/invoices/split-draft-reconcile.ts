import { InvoiceStatus } from "@prisma/client";
import { orderLineTest, roundMoney } from "@routeflow/pricing";
import type { AfterCommit } from "../common/after-commit";
import { QTY_EPSILON, type HeldCounts } from "../orders/merge-idempotency";
import { groupOrderLinesForInvoicing } from "./invoice-line-groups";
import { ORDER_LINE_INCLUDE } from "./invoice-line-name";
import { sameAxis } from "./kept-invoice-lines";
import { creditByLineOf } from "./invoice-edit-policy";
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
    opts?: { preserveStatus?: boolean; planOnly?: boolean; held?: HeldCounts },
  ): Promise<any[]>;
}

/** What `reconcileOrderDraftInvoice` is asked. */
export interface DraftReconcileOpts {
  basis: "order" | "delivered";
  tx?: any;
  after?: AfterCommit;
  shortDraftIsPartial?: boolean;
  /** W-2667: plan the rows, write nothing. */
  planOnly?: boolean;
  /** The editing user's id, for the revision audit rows (null: a system caller). */
  actor?: string | null;
  /** W-2846: an order edit's lines that were billed short ("order" basis only). */
  held?: HeldCounts;
  /** W-2846: this rebuild follows an order edit: it bills what the edits still owe the invoice (orders/invoice-owed.ts). */
  owed?: true;
  /** W-2846: the order is finished (delivered, picked up, shipped): its lone short draft takes what isn't billed yet. */
  finish?: { handOver: boolean };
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
  opts: DraftReconcileOpts,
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
  const { planOnly } = opts;
  const rebuilt = await deps.rebuildSiblingDrafts(plan.order, plan.pairs, basis, db, {
    held: opts.held,
    planOnly,
  });
  if (planOnly) return rebuilt;
  // a line taken off is billed by no draft now: left as it was, its count would read as unclean on the next rebuild
  await db.orderItem.updateMany({
    where: { orderId, status: "CANCELLED", invoicedQty: { not: 0 } },
    data: { invoicedQty: 0 },
  });
  return rebuilt;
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

/** Two or more live invoices, all open drafts, with rows; NULL: not that. */
async function openDrafts(db: any, orderId: string): Promise<any[] | null> {
  const invoices = await db.invoice.findMany({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    select: {
      id: true,
      status: true,
      deliveryBatchId: true,
      discount: true,
      shippingFee: true,
      items: {
        select: {
          id: true,
          orderItemId: true,
          productId: true,
          trackedCategoryId: true,
          description: true,
          subtotal: true,
        },
      },
    },
  });
  return invoices.length > 1 && invoices.every(isOpenOrderDraft) ? invoices : null;
}

/**
 * W-2667: open drafts split by hand: no line or product on two of them (that is part billing), and no category split
 * (its own rule). No save and no delivery is refused over them.
 */
export async function handSplitDrafts(db: any, orderId: string, anyDiscount = false) {
  const invoices = await openDrafts(db, orderId);
  if (!invoices) return false;
  const holder = new Map<string, string>();
  for (const invoice of invoices)
    for (const row of invoice.items) {
      const key = row.orderItemId ?? row.productId;
      if (key && (holder.get(key) ?? invoice.id) !== invoice.id) return false;
      if (key) holder.set(key, invoice.id);
    }
  const items = invoices.flatMap((i: any) => i.items.map((li: any) => ({ li, remainingQty: 1 })));
  if ((await readOnlySplitDeps.groupOrderLinesForInvoicing(items, db)).length > 1) return false;
  return anyDiscount || !(await discountTooBig(db, orderId, invoices));
}

/** W-2667: would what the order leaves on one of these drafts be less than its discount? Then none of them follows. */
async function discountTooBig(db: any, orderId: string, drafts: any[]): Promise<boolean> {
  if (!drafts.some((d) => Number(d.discount ?? 0) > 0)) return false;
  const lines: any[] = await db.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    select: { id: true, productId: true, name: true, subtotal: true },
  });
  const listed = !drafts.some((d) => d.items.some(isLinked)); // a full list took the links: its goods go by product, or name
  return drafts.some((d) => {
    const bills = (row: any, l: any) =>
      row.orderItemId
        ? row.orderItemId === l.id
        : listed && (row.productId ? row.productId === l.productId : row.description === l.name);
    const goods = lines.filter((l) => d.items.some((row: any) => bills(row, l)));
    const own = d.items.filter(
      (row: any) =>
        !isLinked(row) && !(listed && row.productId) && !goods.some((l) => bills(row, l)),
    );
    const left = [...goods, ...own].reduce((sum, x) => sum + Number(x.subtotal), 0);
    return roundMoney(left + Number(d.shippingFee ?? 0) - Number(d.discount ?? 0)) < 0;
  });
}

/**
 * W-2667: does a credit memo or return sit on a row these planned invoices can't carry on: goods without a link, or a line
 * whose product or unit is another now (the writer refuses that one)?
 */
export async function creditHoldsRow(
  db: any,
  planned: ReadonlyArray<{ id: string; lines: any[] }>,
): Promise<boolean> {
  for (const next of planned) {
    const stored = await db.invoiceItem.findMany({
      where: { invoiceId: next.id },
      include: { product: { select: { unitsPerBox: true } } },
    });
    const stuck = stored.filter((row: any) => {
      if (!isLinked(row)) return !!row.productId;
      const to = next.lines.find((l) => l.orderItemId === row.orderItemId);
      return !!to && (to.productId !== row.productId || !sameAxis(row, to));
    });
    const ids = stuck.map((row: any) => row.id);
    if (ids.length) {
      const { creditByLine } = await creditByLineOf(db, next.id, ids);
      if (Object.keys(creditByLine ?? {}).length) return true;
    }
  }
  return false;
}

const isLinked = (row: { orderItemId?: string | null }) => !!row.orderItemId;

/** The after-delivery partition of hand-split drafts; NULL when it isn't clean (a line on two drafts, an unlinked row). */
async function handSplitPlan(
  deps: Pick<SplitReconcileDeps, "groupOrderLinesForInvoicing">,
  orderId: string,
  db: any,
) {
  const plan = await loadResyncInputs(db, orderId);
  // a draft with rows and no linked one (a full-list save dropped them) would have them kept as hand-added fees
  if (!plan?.pairs.every(({ draft: { items } }) => !items.length || items.some(isLinked)))
    return null;
  const groups = await deps.groupOrderLinesForInvoicing(
    plan.order.lineItems.map((li: any) => ({ li, remainingQty: 1 })),
    db,
  );
  return groups.length > 1 ? null : plan; // a category split keeps its own rule
}

/** W-2667: the hand-split drafts' rebuild, NULL: they all stay as they are, also when a credit holds a row it can't carry on. */
export async function followingPlan(deps: SplitReconcileDeps, orderId: string, db: any) {
  const plan = (await openDrafts(db, orderId)) && (await handSplitPlan(deps, orderId, db));
  if (!plan) return null;
  const only = { planOnly: true };
  const rows = await deps.rebuildSiblingDrafts(plan.order, plan.pairs, "order", db, only);
  if (rows.some((row) => row.total < 0)) return null; // a discount is more than the goods left on its draft
  return (await creditHoldsRow(db, rows)) ? null : plan;
}

/**
 * W-2667: nothing rebuilt the part drafts. The ones holding a row the saved order no longer matches, oldest first.
 * `billedBefore`: the order was fully billed before the edit, so a draft that now bills less is out of step too.
 * `handOver`: a draft of hand-added fees alone goes out.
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
  if (invoices.length < 2 || !invoices.every(isOpenOrderDraft)) return [];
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
  const billed = new Map<string, number>();
  for (const it of invoices.flatMap((i: any) => i.items))
    billed.set(it.orderItemId, (billed.get(it.orderItemId) ?? 0) + Number(it.qty));
  const stale = (it: any) => {
    if (!it.orderItemId) return isOrderLine(it);
    const line = byId.get(it.orderItemId);
    if (!line || line.productId !== it.productId) return true;
    const over = billed.get(it.orderItemId)! - Number(line.qty);
    return over > QTY_EPSILON || (billedBefore && over < -QTY_EPSILON);
  };
  const left = (i: any) =>
    (!handOver && i.items.length && !i.items.some(isLinked)) || i.items.some(stale);
  return invoices.filter(left).map((i: any) => i.id);
}

/** W-2667: the hand-split drafts the order has moved away from: a rebuild is due before they go out. */
export const leftDrafts = async (
  db: any,
  orderId: string,
  anyDiscount = false,
): Promise<string[]> =>
  (await handSplitDrafts(db, orderId, anyDiscount)) ? staleDraftsOf(db, orderId, false, true) : [];

/** W-2667: a discount kept the hand-split drafts as they are, and one bills only goods the order doesn't have. */
export async function billsOnlyGoneGoods(db: any, orderId: string): Promise<boolean> {
  if (!(await handSplitDrafts(db, orderId, true))) return false;
  const live = { orderItem: { status: { not: "CANCELLED" as const } } };
  const goods = { OR: [{ orderItemId: { not: null } }, { productId: { not: null } }] }; // a list takes the link
  const discounted = { invoices: { some: { status: "DRAFT", discount: { gt: 0 } } } };
  const where = {
    orderId,
    status: "DRAFT",
    items: { some: goods, none: live },
    order: discounted,
  };
  return (await db.invoice.count({ where })) > 0;
}
