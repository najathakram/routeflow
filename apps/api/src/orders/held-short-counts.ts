import type { Prisma } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { roundQty } from "../common/invoiced-sales";
import { stampOrderItemLinks } from "../invoices/invoice-line-relink";
import { piecesPerQtyOf } from "../credit-notes/line-credit-headroom";
import { ORDER_LINE_ORDER_BY } from "./line-position";
import { heldShortCounts, type HeldCounts } from "./merge-idempotency";

/** A line of the order as it stood before the edit wrote (`HELD_LINE_SELECT`), in list order. */
export interface LineBeforeEdit {
  id: string;
  productId?: string | null;
  name?: string | null;
  status?: unknown;
  qty?: unknown;
  invoicedQty?: unknown;
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: number | null;
}

/**
 * W-2846: `heldShortCounts` by the ids the lines have AFTER the edit wrote them, each in its line's own unit. A full-list
 * save re-creates the lines: they are matched by product (an unlisted line by its name), then in list order, and what is
 * left over on either side goes with the last pair. Lines matched to a short one bill together at most the pieces it
 * billed, so another pack or unit changes the count, never the goods. `billed` is that count for every matched line.
 */
export async function heldCountsAfter(
  tx: Pick<Prisma.TransactionClient, "orderItem">,
  orderId: string,
  before: ReadonlyArray<LineBeforeEdit>,
  recreated: boolean,
): Promise<{ held: HeldCounts; billed: HeldCounts } | undefined> {
  const short = heldShortCounts(before);
  if (!short) return undefined;
  const now = await tx.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    orderBy: ORDER_LINE_ORDER_BY,
    select: {
      id: true,
      productId: true,
      name: true,
      qty: true,
      boxes: true,
      pieces: true,
      unitsPerBox: true,
      product: { select: { unitsPerBox: true } },
    },
  });
  type Line = (typeof now)[number];
  const held = new Map<string, number>();
  const billed = new Map<string, number>();
  const share = (was: ReadonlyArray<LineBeforeEdit>, lines: ReadonlyArray<Line>) => {
    const { product } = lines[0];
    let left = was.reduce(
      (n, l) => n + Number(l.invoicedQty ?? 0) * piecesPerQtyOf({ ...l, product }),
      0,
    );
    for (const line of lines) {
      const per = piecesPerQtyOf(line);
      const places = line.boxes != null ? 1 : 1000; // a box split counts whole pieces
      const most = Math.floor(roundQty((left / per) * places)) / places; // down: never more than was billed
      const count = Math.min(Number(line.qty), most);
      billed.set(line.id, count);
      if (was.some((l) => short.has(l.id))) held.set(line.id, count);
      left -= count * per;
    }
  };

  const live = before.filter((l) => l.status !== "CANCELLED");
  for (const own of live) {
    const line = now.find((l) => l.id === own.id);
    if (line) share([own], [line]);
  }
  if (!recreated) return { held, billed };

  const gone = live.filter((l) => Number(l.qty) > 0 && !billed.has(l.id));
  const made = now.filter((l) => !billed.has(l.id));
  type Named = { productId?: string | null; name?: string | null };
  const keyOf = (l: Named, others: ReadonlyArray<Named>) =>
    l.productId ??
    // an unlisted line renamed in the same save is matched with the other renamed ones
    (others.some((o) => !o.productId && o.name === l.name) ? `name:${l.name}` : "renamed");
  for (const key of new Set(gone.map((l) => keyOf(l, made)))) {
    const was = gone.filter((l) => keyOf(l, made) === key);
    const lines = made.filter((l) => keyOf(l, gone) === key);
    const last = Math.min(was.length, lines.length) - 1;
    for (let i = 0; i < last; i++) share([was[i]], [lines[i]]);
    if (last >= 0) share(was.slice(last), lines.slice(last));
  }
  return { held, billed };
}

/**
 * W-2846: a full-list save re-created the lines under invoices that stay as they are. Each new line takes the count it had
 * billed (`billed`), and the invoice line that bills just that points at it again, so the next save finds them in step.
 */
export async function carryBilledCounts(
  tx: Pick<Prisma.TransactionClient, "orderItem" | "invoice" | "invoiceItem">,
  orderId: string,
  billed: HeldCounts,
): Promise<void> {
  const lines = await tx.orderItem.findMany({
    where: { id: { in: [...billed.keys()] } },
    orderBy: ORDER_LINE_ORDER_BY,
    select: { id: true, productId: true, name: true },
  });
  for (const { id } of lines)
    await tx.orderItem.update({ where: { id }, data: { invoicedQty: billed.get(id) } });
  const invoices = await tx.invoice.findMany({
    where: { orderId, status: { not: "VOID" } },
    select: { id: true, items: { where: { orderItemId: null, systemKind: null } } },
  });
  for (const { id: invoiceId, items } of invoices) {
    const links = items.flatMap((it) => {
      const at = lines.findIndex(
        (l) =>
          (l.productId
            ? l.productId === it.productId
            : !it.productId && l.name === it.description) && Number(it.qty) === billed.get(l.id),
      );
      return at < 0 ? [] : [{ invoiceItemId: it.id, orderItemId: lines.splice(at, 1)[0].id }];
    });
    await stampOrderItemLinks(tx, invoiceId, links);
  }
}

/** The first live invoice whose total isn't the one this edit asks for: it was left as it was, and the save says so. */
export async function invoiceLeftBehind(
  tx: Pick<Prisma.TransactionClient, "invoice">,
  orderId: string,
  asked: ReadonlyArray<{ invoiceId: string; projectedTotal: number }>,
): Promise<string | undefined> {
  const invoices = await tx.invoice.findMany({
    where: { orderId, status: { not: "VOID" } },
    select: { id: true, total: true },
  });
  return asked.find((p) =>
    invoices.some(
      (i) => i.id === p.invoiceId && roundMoney(Number(i.total)) !== roundMoney(p.projectedTotal),
    ),
  )?.invoiceId;
}
