import { InvoiceStatus } from "@prisma/client";
import { orderLineTest } from "@routeflow/pricing";
import { QTY_EPSILON } from "../orders/merge-idempotency";
import { groupOrderLinesForInvoicing } from "./invoice-line-groups";
import { ORDER_LINE_INCLUDE } from "./invoice-line-name";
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
  opts: { basis: "order" | "delivered"; shortDraftIsPartial?: boolean },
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
    // no relink: a full-list save dropped the links, so it gets the notice
    plan = await followingPlan(deps, orderId, db);
  }
  if (!plan) return null;
  const rebuilt = await deps.rebuildSiblingDrafts(plan.order, plan.pairs, basis, db);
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

/**
 * Two or more live invoices, every one an open draft: does a live credit memo or return take from one of them
 * (the floor's own reader)? NULL: not that shape.
 */
async function openDraftsCredit(db: any, orderId: string): Promise<boolean | null> {
  const invoices = await db.invoice.findMany({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    select: { id: true, status: true, deliveryBatchId: true, items: { select: { id: true } } },
  });
  if (invoices.length < 2 || !invoices.every(isOpenOrderDraft)) return null;
  for (const invoice of invoices) {
    const lineIds = invoice.items.map((line: { id: string }) => line.id);
    const credit = await creditByLineOf(db, invoice.id, lineIds);
    if (credit.uncitedCredit || Object.keys(credit.creditByLine ?? {}).length) return true;
  }
  return false;
}

/**
 * W-2667: hand-split drafts a live credit holds still. Nothing restates them, before or after they followed an edit,
 * so the floor has nothing of theirs to guard (until W-2885). A category split is rebuilt and keeps the floor; it is
 * read off the drafts' own rows, which this edit has not touched. `restates`: the invoice-first switch rewrites
 * linked drafts in the save itself, so only drafts a full-list save unlinked are still.
 */
export async function creditHoldsDrafts(db: any, orderId: string, restates?: boolean) {
  if (!(await openDraftsCredit(db, orderId))) return false;
  const rows = await db.invoiceItem.findMany({
    where: { invoice: { orderId, status: { not: InvoiceStatus.VOID } } },
    select: { invoiceId: true, orderItemId: true, trackedCategoryId: true },
  });
  const ids = (of: any[]) => new Set(of.map((r: any) => r.invoiceId)).size;
  if (restates && ids(rows.filter(isLinked)) === ids(rows)) return false;
  const items = rows.map((li: any) => ({ li, remainingQty: 1 }));
  return (await readOnlySplitDeps.groupOrderLinesForInvoicing(items, db)).length <= 1;
}

const isLinked = (row: { orderItemId?: string | null }) => !!row.orderItemId;

/** The after-delivery partition of hand-split drafts; NULL when it isn't clean (a line on two drafts, an unlinked row). */
async function handSplitPlan(
  deps: Pick<SplitReconcileDeps, "groupOrderLinesForInvoicing">,
  orderId: string,
  db: any,
) {
  const plan = await loadResyncInputs(db, orderId);
  // a draft with no linked row (a full-list save dropped them) would have its rows kept as hand-added fees
  if (!plan || !plan.pairs.every((p) => p.draft.items.some(isLinked))) return null;
  const groups = await deps.groupOrderLinesForInvoicing(
    plan.order.lineItems.map((li: any) => ({ li, remainingQty: 1 })),
    db,
  );
  return groups.length > 1 ? null : plan; // a category split keeps its own rule
}

/** W-2667: the hand-split drafts' rebuild, NULL: they stay as they are. */
export async function followingPlan(
  deps: Pick<SplitReconcileDeps, "groupOrderLinesForInvoicing">,
  orderId: string,
  db: any,
) {
  return (await openDraftsCredit(db, orderId)) === false ? handSplitPlan(deps, orderId, db) : null;
}

/**
 * W-2667: nothing rebuilt the part drafts. The first one holding a row the saved order no longer matches, or NULL.
 * `billedBefore`: the order was fully billed before the edit, so a draft that now bills less is out of step too.
 */
export async function staleDraftOf(
  db: any,
  orderId: string,
  billedBefore: boolean,
): Promise<string | null> {
  const invoices = await db.invoice.findMany({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      status: true,
      deliveryBatchId: true,
      items: {
        select: {
          orderItemId: true,
          productId: true,
          qty: true,
          unitPrice: true,
          description: true,
        },
      },
    },
  });
  if (invoices.length < 2 || !invoices.every(isOpenOrderDraft)) return null;
  const lines = await db.orderItem.findMany({
    where: { orderId },
    select: { id: true, productId: true, name: true, status: true, qty: true, unitPrice: true },
  });
  const live = lines.filter((l: any) => l.status !== "CANCELLED");
  const byId = new Map<string, any>(live.map((l: any) => [l.id, l]));
  const isOrderLine = orderLineTest(live);
  const held = await creditHoldsDrafts(db, orderId);
  const billed = new Map<string, number>();
  for (const it of invoices.flatMap((i: any) => i.items))
    billed.set(it.orderItemId, (billed.get(it.orderItemId) ?? 0) + Number(it.qty));
  const stale = (it: any) => {
    if (!it.orderItemId) return isOrderLine(it);
    const line = byId.get(it.orderItemId);
    if (!line || line.productId !== it.productId) return true;
    if (held && Number(it.unitPrice) > Number(line.unitPrice)) return true; // a price cut it didn't take
    const over = billed.get(it.orderItemId)! - Number(line.qty);
    return over > QTY_EPSILON || (billedBefore && over < -QTY_EPSILON);
  };
  return invoices.find((i: any) => !i.items.some(isLinked) || i.items.some(stale))?.id ?? null;
}
