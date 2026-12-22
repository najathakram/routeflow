import { roundMoney, toPieces } from "@routeflow/pricing";
import { PrismaService } from "../prisma/prisma.service";
import { DEAD_RETURN_STATUSES } from "../returns/return-statuses";
import {
  ACCRUAL_CREDIT_NOTE_FILTER,
  ACCRUAL_REVENUE_STATUSES,
  EXCLUDE_OPENING_CREDIT_NOTES,
  EXCLUDE_OPENING_INVOICES,
  eventWindowOf,
  fetchCostIndex,
  fetchProductCostFacts,
  resolveUnitCost,
} from "./invoiced-sales";

/**
 * W-2565: the cost of goods that came back on a credit memo and went back on the shelf, which both profit reports take
 * out of cost of goods, in the memo's month (tenant time). Per return and product: the billed share of the pieces its
 * `RET-` stock rows show on the shelf, at what the sale lines were charged, and never more than those lines were charged
 * over all returns of them (memo order). A positive number, rounded once.
 */
export async function returnedCost(
  db: ReturnType<PrismaService["forTenant"]>,
  {
    from,
    to,
    timeZone,
    excludeTobacco = false,
  }: { from: Date; to: Date; timeZone?: string | null; excludeTobacco?: boolean },
): Promise<number> {
  const window = eventWindowOf({ gte: from, lte: to }, timeZone);
  const liveMemos = {
    ...ACCRUAL_CREDIT_NOTE_FILTER,
    OR: [...EXCLUDE_OPENING_CREDIT_NOTES.OR], // a copy: Prisma wants a mutable array
  };
  const inWindow = await db.creditNote.findMany({
    where: { ...liveMemos, createdAt: window },
    select: { id: true },
  });
  if (inWindow.length === 0) return 0;
  const counted = new Set(inWindow.map((m) => m.id));
  const liveReturns = { status: { notIn: DEAD_RETURN_STATUSES } };
  const first = await db.return.findMany({
    where: { ...liveReturns, creditNoteId: { in: [...counted] } },
    select: { items: { where: { restock: true }, select: { productId: true } } },
  });
  const sold = [...new Set(first.flatMap((r) => r.items.map((i) => i.productId)))];
  if (sold.length === 0) return 0;

  // every live return of these products: the earlier ones use up the sale lines first, also from before the window
  const returns = await db.return.findMany({
    where: {
      ...liveReturns,
      creditNoteId: { not: null },
      items: { some: { restock: true, productId: { in: sold } } },
    },
    select: {
      id: true,
      orderId: true,
      creditNoteId: true,
      items: {
        where: { restock: true, productId: { in: sold } },
        select: {
          productId: true,
          qty: true,
          neverBilledQty: true,
          sourceOrderId: true,
          sourceInvoiceItemId: true,
        },
      },
    },
  });
  const memos = await db.creditNote.findMany({
    where: {
      ...liveMemos,
      id: { in: returns.map((r) => r.creditNoteId!) },
      createdAt: { ...window, gte: undefined },
    },
    select: { id: true, createdAt: true },
  });
  const memoAt = new Map(memos.map((m) => [m.id, m.createdAt.getTime()]));

  // one claim per return and product, in memo order
  const claims = returns
    .filter((r) => memoAt.has(r.creditNoteId!))
    .sort(
      (a, b) =>
        memoAt.get(a.creditNoteId!)! - memoAt.get(b.creditNoteId!)! || a.id.localeCompare(b.id),
    )
    .flatMap((r) =>
      [...new Set(r.items.map((i) => i.productId))].map((productId) => {
        const items = r.items.filter((i) => i.productId === productId);
        const qty = items.reduce((s, i) => s + Number(i.qty), 0);
        const neverBilled = items.reduce((s, i) => s + Number(i.neverBilledQty ?? 0), 0);
        return {
          reference: `RET-${r.id.slice(0, 8)}`,
          productId,
          counted: counted.has(r.creditNoteId!),
          billedShare: qty > 0 ? (qty - neverBilled) / qty : 0,
          pinned: items.flatMap((i) => i.sourceInvoiceItemId ?? []),
          orderIds: items.map((i) => i.sourceOrderId ?? r.orderId),
        };
      }),
    );

  const shelfRows = await db.stockMovement.findMany({
    where: {
      type: "RETURN",
      reference: { in: claims.map((c) => c.reference) },
      productId: { in: sold },
    },
    select: { reference: true, productId: true, quantity: true },
  });
  const shelf = new Map<string, number>();
  for (const row of shelfRows) {
    const key = `${row.reference} ${row.productId}`;
    shelf.set(key, (shelf.get(key) ?? 0) + Number(row.quantity)); // an undo is a negative row
  }

  // census: X sold lines, for their cost only
  const invoices = await db.invoice.findMany({
    where: {
      ...EXCLUDE_OPENING_INVOICES,
      OR: [
        { items: { some: { id: { in: claims.flatMap((c) => c.pinned) } } } },
        { orderId: { in: claims.flatMap((c) => c.orderIds) } },
      ],
    },
    select: {
      status: true,
      orderId: true,
      issueDate: true,
      items: {
        select: {
          id: true,
          productId: true,
          qty: true,
          boxes: true,
          pieces: true,
          unitsPerBox: true,
          unitLabel: true,
          product: { select: { unitsPerBox: true, isTobacco: true } },
        },
      },
    },
  });
  const existing = new Set(invoices.flatMap((inv) => inv.items.map((i) => i.id)));
  const lines = invoices
    .filter((inv) => !(ACCRUAL_REVENUE_STATUSES.notIn as readonly string[]).includes(inv.status))
    .flatMap((inv) =>
      inv.items.map((i) => ({ ...i, orderId: inv.orderId, issueDate: inv.issueDate })),
    );

  const until = new Date(Math.max(0, ...lines.map((l) => l.issueDate.getTime())));
  const [costIndex, costFacts] = await Promise.all([
    fetchCostIndex(db, sold, until),
    fetchProductCostFacts(db, sold),
  ]);

  const used = new Map<string, number>(); // line id -> pieces already given back
  let total = 0;
  for (const claim of claims) {
    const back =
      Math.max(0, shelf.get(`${claim.reference} ${claim.productId}`) ?? 0) * claim.billedShare;
    // the pinned sale lines; when none is left (edited away) or none was stored, the sale order's lines
    const pinned = claim.pinned.some((id) => existing.has(id));
    const own = lines
      .filter(
        (l) =>
          l.productId === claim.productId &&
          (pinned
            ? claim.pinned.includes(l.id)
            : l.orderId != null && claim.orderIds.includes(l.orderId)),
      )
      .map((l) => {
        const pieces = toPieces(l, l.qty, l.product?.unitsPerBox);
        return { line: l, pieces, left: pieces - (used.get(l.id) ?? 0) };
      });
    const left = own.reduce((s, l) => s + l.left, 0);
    if (back <= 0 || left <= 0) continue;
    const share = Math.min(back, left) / left;
    for (const { line, pieces, left: open } of own) {
      if (pieces <= 0) continue;
      used.set(line.id, (used.get(line.id) ?? 0) + open * share);
      if (!claim.counted || (excludeTobacco && line.product?.isTobacco)) continue;
      const unit = resolveUnitCost(
        costIndex,
        claim.productId,
        line.issueDate,
        costFacts.get(claim.productId),
      );
      total += Number(line.qty) * unit * ((open * share) / pieces);
    }
  }
  return roundMoney(total);
}
