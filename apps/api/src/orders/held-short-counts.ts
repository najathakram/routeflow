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
 * save re-creates the lines: they are matched by product (an unlisted line by its name), first by the line id the list
 * names, then by equal count, then in list order, and what is left over on either side goes with the last pair. Lines
 * matched to a short one bill together at most the pieces it billed, so another pack or unit changes the count, never the
 * goods. `asked` is `before` with what is owed counted as billed (invoice-owed.ts): it decides what is short, and how
 * much. `billed` is the count each matched line has on the invoice as it stands.
 *
 * `joined`: the save folded other goods into this order (a cart, or other orders). What was billed or due on either side
 * stays billed; only what was left out on purpose stays out. The lines given are those left short on the other orders.
 */
export async function heldCountsAfter(
  tx: Pick<Prisma.TransactionClient, "orderItem">,
  orderId: string,
  before: ReadonlyArray<LineBeforeEdit>,
  {
    asked = before,
    recreated,
    joined,
    all,
  }: {
    asked?: ReadonlyArray<LineBeforeEdit>;
    /** A full-list save: its entries (`writtenOrder`). */
    recreated?: ReadonlyArray<ListEntry>;
    joined?: ReadonlyArray<LineBeforeEdit>;
    /** W-2900: match the lines also when none was left short. */
    all?: boolean;
  } = {},
): Promise<{ held: HeldCounts; billed: HeldCounts } | undefined> {
  const short = heldShortCounts(asked);
  if (!short && !joined?.length && !all) return undefined;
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
  const pieces = (l: LineBeforeEdit, { product }: Line, count: unknown = l.qty) =>
    Number(count ?? 0) * piecesPerQtyOf({ ...l, product });
  const counts = (was: ReadonlyArray<LineBeforeEdit>, lines: ReadonlyArray<Line>, more = 0) => {
    let left = was.reduce((n, l) => n + pieces(l, lines[0], l.invoicedQty), more);
    return lines.map((line) => {
      const per = piecesPerQtyOf(line);
      const places = line.boxes != null ? 1 : 1000; // a box split counts whole pieces
      const most = Math.floor(roundQty((left / per) * places)) / places; // down: never more than was billed
      const count = Math.min(Number(line.qty), most);
      left -= count * per;
      return [line.id, count] as const;
    });
  };
  const share = (was: ReadonlyArray<LineBeforeEdit>, lines: ReadonlyArray<Line>) => {
    for (const [id, count] of counts(was, lines)) billed.set(id, count);
    const { grown, out } = joinedPieces(was, lines);
    if (!out && !was.some((l) => short?.has(l.id))) return;
    const due = asked
      .filter((l) => was.some((w) => w.id === l.id))
      .map((l) => (short?.has(l.id) ? l : { ...l, invoicedQty: l.qty })); // not left short: due in full
    for (const [id, count] of counts(due, lines, grown - out)) held.set(id, count);
  };
  /** The pieces other orders added to these lines, and how many of those were left out on purpose there. */
  const leftOut = new Map(joined?.map((l) => [l, Number(l.qty) - Number(l.invoicedQty ?? 0)]));
  const joinedPieces = (was: ReadonlyArray<LineBeforeEdit>, lines: ReadonlyArray<Line>) => {
    if (!joined) return { grown: 0, out: 0 };
    const sum = (ls: ReadonlyArray<LineBeforeEdit>) =>
      ls.reduce((n, l) => n + pieces(l, lines[0]), 0);
    const grown = Math.max(0, sum(lines) - sum(was));
    let out = 0;
    for (const [l, count] of leftOut) {
      if ((l.productId ?? l.name) !== (lines[0].productId ?? lines[0].name)) continue;
      const take = Math.min(pieces(l, lines[0], count), grown - out);
      out += take;
      leftOut.set(l, count - take / piecesPerQtyOf({ ...l, product: lines[0].product }));
    }
    return { grown, out };
  };

  const live = before.filter((l) => l.status !== "CANCELLED");
  for (const was of live) {
    const line = now.find((l) => l.id === was.id);
    if (line) share([was], [line]);
  }
  const own = new Set(live.map((l) => l.id));
  if (!recreated) {
    for (const line of joined?.length ? now.filter((l) => !own.has(l.id)) : []) share([], [line]);
    return { held, billed };
  }

  const gone = live.filter((l) => Number(l.qty) > 0 && !billed.has(l.id));
  const made = now.filter((l) => !billed.has(l.id));
  // the new lines follow the list one to one, or its ids say nothing
  const inStep =
    recreated.length === made.length &&
    made.every((l, n) => l.productId === (recreated[n].productId ?? null));
  const named = new Map(inStep ? made.map((l, n) => [l.id, lineOf(recreated[n])]) : []);
  type Named = { productId?: string | null; name?: string | null };
  const keyOf = (l: Named, others: ReadonlyArray<Named>) =>
    l.productId ??
    // an unlisted line renamed in the same save is matched with the other renamed ones
    (others.some((o) => !o.productId && o.name === l.name) ? `name:${l.name}` : "renamed");
  for (const key of new Set(gone.map((l) => keyOf(l, made)))) {
    const was = gone.filter((l) => keyOf(l, made) === key);
    const lines = made.filter((l) => keyOf(l, gone) === key);
    const pair = (same: (old: LineBeforeEdit, line: Line) => boolean) => {
      for (const old of [...was]) {
        const at = lines.findIndex((line) => same(old, line));
        if (at < 0) continue;
        // the last one of a side is shared when the other has more: a line split in two, or two made one bigger line
        if (was.length === 1 && lines.length > 1 && !joined) continue;
        if (
          lines.length === 1 &&
          was.length > 1 &&
          pieces(lines[at], lines[at]) > pieces(old, lines[at])
        )
          continue;
        share([old], lines.splice(at, 1));
        was.splice(was.indexOf(old), 1);
      }
    };
    pair((old, line) => named.get(line.id) === old.id);
    pair((old, line) => pieces(old, line) === pieces(line, line));
    const last = Math.min(was.length, lines.length) - 1;
    for (let i = 0; i < last; i++) share([was[i]], [lines[i]]);
    // a merge splits no line: what is left over on its side is new
    if (last >= 0) share(was.slice(last), joined ? [lines[last]] : lines.slice(last));
  }
  return { held, billed };
}

type ListEntry = {
  id?: string;
  orderItemId?: string;
  sourceLineId?: string;
  productId?: string | null;
};
const lineOf = (e: ListEntry) => e.id ?? e.orderItemId ?? e.sourceLineId;

/** A full list in the order it is written: a buyer's goes in the slots of the lines it replaces, its new lines last. */
export function writtenOrder(
  list: ReadonlyArray<ListEntry>,
  before: ReadonlyArray<{ id: string }>,
  role: string | undefined,
): ReadonlyArray<ListEntry> {
  if (role !== "CUSTOMER") return list;
  const slot = (e: ListEntry) => {
    const at = before.findIndex((l) => l.id === lineOf(e));
    return at < 0 ? before.length : at;
  };
  return [...list].sort((a, b) => slot(a) - slot(b));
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
