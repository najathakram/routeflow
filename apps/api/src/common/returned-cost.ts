import { roundMoney, toPieces } from "@routeflow/pricing";
import { PrismaService } from "../prisma/prisma.service";
import {
  boxIntrosIn,
  introsAfter,
  introsAfterLine,
  packFactor,
  packIntrosOf,
  soldPieces,
} from "../products/pack-intro-undo";
import { CASH_REFUNDED_RETURN_WHERE } from "../returns/inline-return-refund";
import { DEFAULT_SOLD_WINDOW_DAYS } from "../returns/inline-returns-quote.service";
import { DEAD_RETURN_STATUSES } from "../returns/return-statuses";
import { returnNettingDate } from "../sales-facts/sales-facts.rules";
import { chunks } from "./id-chunks";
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
 * W-2565, W-2718: the cost of goods that came back on a credit memo, or with the money paid back, and went back on the
 * shelf, which both profit reports take out of cost of goods, in the month sales drop (`returnNettingDate`, tenant
 * time). Per returned line: its billed part of the pieces the
 * return's `RET-` stock rows show on the shelf, at what its sale line was charged, and never more than a sale line was
 * charged over all returns of it (in that date order). Counted in today's pieces, so a pack size answered later moves no month.
 * A positive number, rounded once.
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
  const liveReturns = { status: { notIn: DEAD_RETURN_STATUSES } };
  // Postgres takes 32,766 values in one statement: every id list below goes in batches, each value once
  const unique = (ids: string[]) => chunks([...new Set(ids)]);
  const first = (
    await Promise.all(
      [
        ...unique(inWindow.map((m) => m.id)).map((ids) => ({
          ...liveReturns,
          creditNoteId: { in: ids },
        })),
        { ...CASH_REFUNDED_RETURN_WHERE, refundedAt: window },
      ].map((where) =>
        db.return.findMany({
          where,
          select: { items: { where: { restock: true }, select: { productId: true } } },
        }),
      ),
    )
  ).flat();
  const sold = [...new Set(first.flatMap((r) => r.items.map((i) => i.productId)))];
  if (sold.length === 0) return 0;

  // every live return of these products: the earlier ones use up the sale lines first, also from before the window
  const upToEnd = { ...window, gte: undefined };
  const returns = await db.return.findMany({
    where: {
      ...liveReturns,
      OR: [{ creditNoteId: { not: null } }, { ...CASH_REFUNDED_RETURN_WHERE, refundedAt: upToEnd }],
      items: { some: { restock: true, productId: { in: sold } } },
    },
    select: {
      id: true,
      kind: true,
      customerId: true,
      orderId: true,
      creditNoteId: true,
      refundMethod: true,
      refundedAt: true,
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
  const memos = (
    await Promise.all(
      unique(returns.flatMap((r) => r.creditNoteId ?? [])).map((ids) =>
        db.creditNote.findMany({
          where: { ...liveMemos, id: { in: ids }, createdAt: upToEnd },
          select: { id: true, createdAt: true },
        }),
      ),
    )
  ).flat();
  const memoById = new Map(memos.map((m) => [m.id, m]));

  // one claim per returned line, in the order sales dropped; on one return a line naming its sale goes first
  const claims = returns
    .flatMap((r) => {
      const at = returnNettingDate(r, memoById)?.getTime(); // none: a memo after the window, or voided
      return at == null ? [] : [{ r, at }];
    })
    .sort((a, b) => a.at - b.at || a.r.id.localeCompare(b.r.id))
    .flatMap(({ r, at }) =>
      [...r.items]
        .sort((a, b) => Number(!a.sourceInvoiceItemId) - Number(!b.sourceInvoiceItemId))
        .map((item) => {
          const ofProduct = r.items
            .filter((i) => i.productId === item.productId)
            .reduce((s, i) => s + Number(i.qty), 0);
          const billed = Number(item.qty) - Number(item.neverBilledQty ?? 0);
          return {
            reference: `RET-${r.id.slice(0, 8)}`,
            productId: item.productId,
            counted: at >= window.gte.getTime(), // everything later than the window was left out above
            at,
            share: ofProduct > 0 ? billed / ofProduct : 0, // of what the return put on the shelf
            pinned: item.sourceInvoiceItemId,
            // a credit memo made with products hangs on a carrying order, which is not the sale
            orderId: item.sourceOrderId ?? (r.kind === "INLINE" ? null : r.orderId),
            customerId: r.customerId,
          };
        }),
    );

  const intros = new Map(
    await Promise.all(sold.map(async (id) => [id, await packIntrosOf(db, id)] as const)),
  );
  const boxesOf = (productId: string) => boxIntrosIn(intros.get(productId) ?? []);

  const shelfRows = (
    await Promise.all(
      unique(claims.map((c) => c.reference)).map((references) =>
        db.stockMovement.findMany({
          where: { type: "RETURN", reference: { in: references }, productId: { in: sold } },
          select: { reference: true, productId: true, quantity: true, createdAt: true },
        }),
      ),
    )
  ).flat();
  const shelf = new Map<string, number>();
  for (const row of shelfRows) {
    const key = `${row.reference} ${row.productId}`;
    const factor = packFactor(introsAfter(boxesOf(row.productId!), row.createdAt));
    shelf.set(key, (shelf.get(key) ?? 0) + Number(row.quantity) * factor); // an undo is a negative row
  }

  // census: X sold lines, for their cost only
  const anySales = claims.filter((c) => !c.pinned && !c.orderId);
  const wanted = [
    ...unique(claims.flatMap((c) => c.pinned ?? [])).map((ids) => ({
      items: { some: { id: { in: ids } } },
    })),
    ...unique(claims.flatMap((c) => c.orderId ?? [])).map((ids) => ({ orderId: { in: ids } })),
    ...unique(anySales.map((c) => c.customerId)).map((ids) => ({
      customerId: { in: ids },
      items: { some: { productId: { in: sold } } },
    })),
  ];
  const found = await Promise.all(
    wanted.map((where) =>
      db.invoice.findMany({
        where: { ...EXCLUDE_OPENING_INVOICES, ...where },
        select: {
          id: true,
          status: true,
          orderId: true,
          customerId: true,
          issueDate: true,
          items: {
            where: { productId: { in: sold } },
            select: {
              id: true,
              productId: true,
              qty: true,
              boxes: true,
              pieces: true,
              unitsPerBox: true,
              unitLabel: true,
              createdAt: true,
              product: { select: { unitsPerBox: true, isTobacco: true } },
            },
          },
        },
      }),
    ),
  );
  // two batches can answer with the same invoice
  const invoices = [...new Map(found.flat().map((inv) => [inv.id, inv])).values()];
  const lines = invoices
    .filter((inv) => !(ACCRUAL_REVENUE_STATUSES.notIn as readonly string[]).includes(inv.status))
    .flatMap((inv) =>
      inv.items.map((i) => ({
        ...i,
        orderId: inv.orderId,
        customerId: inv.customerId,
        issueDate: inv.issueDate,
      })),
    );
  const live = new Set(lines.map((l) => l.id));
  /** A sale line in today's pieces. An answer after the line says what it counted in, never today's pack (B786). */
  const piecesOf = (l: (typeof lines)[number]) => {
    const answers = intros.get(l.productId!) ?? [];
    const todaysPack = l.product?.unitsPerBox;
    const answered = answers.some((i) => i.at > l.createdAt);
    return (
      toPieces(l, l.qty, answered ? 1 : todaysPack) *
      packFactor(introsAfterLine(boxesOf(l.productId!), l, todaysPack))
    );
  };

  const until = new Date(lines.reduce((max, l) => Math.max(max, l.issueDate.getTime()), 0));
  const [costIndex, costFacts] = await Promise.all([
    fetchCostIndex(db, sold, until),
    fetchProductCostFacts(db, sold),
  ]);

  const linesOf = new Map<string, typeof lines>(); // by product, once: not every line for every claim
  for (const l of lines) {
    const list = linesOf.get(l.productId!);
    if (list) list.push(l);
    else linesOf.set(l.productId!, [l]);
  }
  const used = new Map<string, number>(); // line id -> pieces already given back
  let total = 0;
  for (const claim of claims) {
    const back = Math.max(0, shelf.get(`${claim.reference} ${claim.productId}`) ?? 0) * claim.share;
    // the pinned sale line; gone (edited or voided) or never stored: the sale order's lines; no sale named at all (sold
    // before what the return screen looks at): the customer's sales of the product before the return: older than the
    // screen looks first, newest first
    const pinned = claim.pinned != null && live.has(claim.pinned);
    const anySale = !claim.pinned && !claim.orderId;
    // a sale older than the return screen looked at is the one a memo with no stored sale was given from
    const lookBack = claim.at - DEFAULT_SOLD_WINDOW_DAYS * 86_400_000;
    const old = (l: (typeof lines)[number]) => Number(l.issueDate.getTime() < lookBack);
    const own = (linesOf.get(claim.productId) ?? [])
      .filter((l) => {
        if (pinned) return l.id === claim.pinned;
        if (!anySale) return l.orderId != null && l.orderId === claim.orderId;
        return l.customerId === claim.customerId && l.issueDate.getTime() <= claim.at;
      })
      .sort(
        (a, b) =>
          old(b) - old(a) ||
          b.issueDate.getTime() - a.issueDate.getTime() ||
          b.id.localeCompare(a.id),
      )
      .map((l) => {
        const pieces = piecesOf(l);
        return { line: l, pieces, left: pieces - (used.get(l.id) ?? 0) };
      });
    const left = own.reduce((s, l) => s + l.left, 0);
    if (back <= 0 || left <= 0) continue;
    let toTake = Math.min(back, left);
    const share = toTake / left;
    for (const { line, pieces, left: open } of own) {
      const take = anySale ? Math.min(open, toTake) : open * share;
      toTake -= take;
      if (pieces <= 0 || take <= 0) continue;
      used.set(line.id, (used.get(line.id) ?? 0) + take);
      if (!claim.counted || (excludeTobacco && line.product?.isTobacco)) continue;
      const unit = resolveUnitCost(
        costIndex,
        claim.productId,
        line.issueDate,
        costFacts.get(claim.productId),
      );
      // the same count the profit report costs the sale at
      const sold = soldPieces(line, intros.get(claim.productId), line.product?.unitsPerBox);
      total += sold * unit * (take / pieces);
    }
  }
  return roundMoney(total);
}
