/* eslint-disable @typescript-eslint/no-explicit-any -- the tenant client and a transaction both fit `db` */
import { MovementType } from "@prisma/client";
import type { InventoryImportRow } from "@routeflow/types";
import { collectedDayOf } from "../common/calendar-date";
import { roundQty } from "../common/invoiced-sales";
import { STOCK_COUNT_REFERENCE_PREFIX } from "../inventory/stock-count-commit";
import { isMarkedNote } from "../inventory/stock-mark";
import { orderStockReference } from "../orders/order-stock";

/**
 * W-3418 (G4 "The stock file"): what moved a product's stock after a file was saved, read from the stock log, and what the
 * file's figure comes to with it. Reads only; `inventory-import.ts` writes. Nothing here runs unless the page asks.
 */
const ORDER = orderStockReference("");

/**
 * goods = sold, received, returned; count = a typed count; file = a stock file or a repair row; hand = any other
 * correction. A count is known by its reference and note, never by its reason: a person picks the reason.
 */
function kindOf(type: string, reference: string, notes: string) {
  if (/^(stock-import|UNIT-REPAIR|B562):/.test(reference)) return "file";
  if (([MovementType.SALE, MovementType.PURCHASE, MovementType.RETURN] as string[]).includes(type))
    return "goods";
  const typed = reference === "PRODUCT_COUNT" || reference.startsWith(STOCK_COUNT_REFERENCE_PREFIX);
  return typed && notes.includes("mode=REPLACE") ? "count" : "hand";
}

/** Every stock row of these products entered after `after`, oldest first, with the paper behind it. */
export async function readMovesAfter(db: any, tenantId: string, products: string[], after: Date) {
  const rows: any[] = await db.stockMovement.findMany({
    where: {
      tenantId,
      productId: { in: products },
      createdAt: { gt: after },
      quantity: { not: 0 },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const orderId = (r: any) =>
    r.reference?.startsWith(ORDER) ? r.reference.slice(ORDER.length) : "";
  // scan-ok: draft-payment-not-void: this is the INVOICE's own status, read for its number; no payment is read here
  const invoices = {
    where: { status: { not: "VOID" } },
    select: { invoiceNumber: true, issueDate: true },
    orderBy: { createdAt: "asc" },
    take: 1,
  };
  const dates = { orderDate: true, offlineCreatedAt: true, createdAt: true };
  const orders: any[] = await db.order.findMany({
    where: { tenantId, id: { in: [...new Set(rows.map(orderId))] } },
    select: { id: true, orderNumber: true, ...dates, invoices },
  });
  const byId = new Map(orders.map((o) => [o.id, o]));
  return rows.map((r) => {
    const order = byId.get(orderId(r));
    const invoice = order?.invoices[0];
    return {
      productId: r.productId as string,
      type: r.type as string,
      qty: Number(r.quantity),
      stock: Number(r.stockAfter),
      kind: kindOf(r.type, r.reference ?? "", r.notes ?? ""),
      /** Follows a sale's paper: no goods moved then, so the shelf the file shows had them already (W-3410). */
      marked: isMarkedNote(r.notes),
      at: r.createdAt as Date,
      /** The paper behind it, when it was made, and the day it carries; a sale taken offline has its instant. */
      word: invoice ? "invoice" : order ? "order" : "",
      paper: (invoice?.invoiceNumber ??
        order?.orderNumber ??
        (r.type === "PURCHASE" ? r.reference : null)) as string | null,
      made: (order ?? r).createdAt as Date,
      offline: (order?.offlineCreatedAt ?? null) as Date | null,
      day: (order
        ? (order.orderDate ?? invoice?.issueDate)
        : r.type === "SALE"
          ? null
          : r.effectiveAt) as Date | null | undefined,
    };
  });
}
type StockMove = Awaited<ReturnType<typeof readMovesAfter>>[number];

const pieces = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 3 });
const total = (moves: StockMove[]) => roundQty(moves.reduce((t, m) => t + m.qty, 0));
const listed = (all: string[]) => {
  const few = all.length > 6 ? [...all.slice(0, 5), `${all.length - 5} more`] : all;
  return few.length < 2 ? few.join("") : `${few.slice(0, -1).join(", ")} and ${few.at(-1)}`;
};

/** "8:14 AM", or "Dec 27, 8:14 AM" when it isn't today. A business without a zone reads UTC, and it says so. */
export function clockWords(at: Date, timeZone: string): string {
  const today = collectedDayOf(at, timeZone) === collectedDayOf(new Date(), timeZone);
  const day = today ? {} : ({ month: "short", day: "numeric" } as const);
  const said = at.toLocaleString("en-US", { timeZone, ...day, hour: "numeric", minute: "2-digit" });
  return said.replace(/\u202f/g, " ") + (timeZone === "UTC" ? " UTC" : "");
}

/** "15 sold since 8:14 AM on invoices 1040 and 1041, 200 received on BILL-7". */
function movedWords(moves: StockMove[], clock: string): string {
  const words = [
    ["SALE", -1, "sold", "put back from sales"],
    ["PURCHASE", 1, "received", "taken off deliveries"],
    ["RETURN", 1, "returned", "taken off returns"],
  ] as const;
  const parts = words.flatMap(([type, sign, plus, minus]) => {
    const mine = moves.filter((m) => m.type === type);
    const n = total(mine) * sign;
    const on = ["invoice", "order", ""].flatMap((word) => {
      const nos = [...new Set(mine.flatMap((m) => (m.word === word && m.paper) || []))];
      return nos.length ? `${word && word + (nos.length > 1 ? "s " : " ")}${listed(nos)}` : [];
    });
    if (n === 0) return [];
    return [
      [
        `${pieces(Math.abs(n))} ${n > 0 ? plus : minus}`,
        on.length ? ` on ${on.join(" and ")}` : "",
      ],
    ];
  });
  return parts.map(([n, on], i) => `${n}${i ? "" : ` since ${clock}`}${on}`).join(", ");
}

/**
 * The file's figure with the time the file was saved: what was sold and received after it is added, a paper dated before it
 * is named and left out (the shelf already showed it). After a count typed since, today's stock stays, whatever changed it:
 * the log can't tell a correction that put a wrong file right from goods that were really lost.
 */
export function withTime(
  closing: number,
  now: number,
  moves: StockMove[],
  saved: Date,
  zone: string,
): NonNullable<InventoryImportRow["file"]> {
  const clock = clockWords(saved, zone);
  const day = (d: Date) => collectedDayOf(d, zone);
  const early = (m: StockMove) =>
    m.offline ? m.offline < saved : !!m.day && day(m.day) < day(saved);
  const later = moves.filter((m) => m.at > saved);
  const count = later.findLast((m) => m.kind === "count" && !early(m));
  if (count) {
    const at = clockWords(count.at, zone);
    const says = [
      `Counted ${/^\d/.test(at) ? "at" : "on"} ${at}: ${pieces(count.stock)}${now === count.stock ? "" : `, now ${pieces(now)}`}. The file is from ${clock}.`,
    ];
    if (later.slice(later.indexOf(count) + 1).some((m) => m.kind !== "goods"))
      says.push(
        `A stock file or a correction changed it after the count. If ${pieces(now)} isn't on the shelf, count it again.`,
      );
    return { own: "counted", figure: now, says: says.length > 1 || now !== closing ? says : [] };
  }

  const goods = later.filter((m) => m.kind === "goods" && !m.marked);
  const since = goods.filter((m) => !early(m));
  const figure = roundQty(closing + total(since));
  const late = goods.filter(early);
  const named = [
    ...new Set(late.map((m) => `${m.word} ${m.paper ?? "a delivery"}`.trim())),
  ].flatMap((name) => {
    const mine = late.filter((m) => `${m.word} ${m.paper ?? "a delivery"}`.trim() === name);
    const n = total(mine);
    const on = new Date(day((mine[0].offline ?? mine[0].day) as Date));
    const dated = on.toLocaleDateString("en-US", {
      timeZone: "UTC",
      month: "short",
      day: "numeric",
    });
    // an older order cut, or a bill taken back, was changed after it, not entered
    const isNew = mine[0].made > saved && n < 0 === (mine[0].type === "SALE");
    const entered = isNew ? "entered" : "changed";
    const its = Math.abs(n) === 1 ? "1 piece isn't" : `${pieces(Math.abs(n))} pieces aren't`;
    if (n === 0) return [];
    return `${name[0].toUpperCase()}${name.slice(1)}, dated ${dated}, was ${entered} after ${clock}. Its ${its} ${n < 0 ? "taken off" : "added"} again.`;
  });
  const hand = total(later.filter((m) => m.kind === "hand"));
  if (hand)
    named.push(`A correction of ${pieces(hand)} by hand after ${clock} isn't in this figure.`);
  const moved = movedWords(since, clock);
  if (!moved && !named.length) return { figure, says: [] };
  return { figure, says: [`With the time: ${pieces(figure)}${moved && `, ${moved}`}.`, ...named] };
}

/**
 * The page's `page` field. The check: `{ clock, saved }`, both read off the person's computer in ms, so a wrong clock there
 * shifts nothing. The import: `{ saved, leave, time }`: the time the check answered, the lines the page showed as staying at
 * RouteFlow's own figure, and the lines the time counts for; a line in neither is set as in the file. Missing or
 * unreadable = a plain import, exactly as without it: never a refusal.
 */
export function parseStockFilePage(raw: string | undefined) {
  try {
    const { clock, saved, leave, time } = JSON.parse(raw ?? "");
    const at = new Date(
      typeof saved === "string" ? saved : Date.now() - Math.max(0, clock - saved),
    );
    if (Number.isNaN(at.getTime())) return undefined;
    return { saved: at, leave: new Set<number>(leave), time: new Set<number>(time) };
  } catch {
    return undefined;
  }
}
export type StockFilePage = NonNullable<ReturnType<typeof parseStockFilePage>>;

/** The products export's last column: when its Stock was read. ISO text, which a spreadsheet leaves alone. */
export const STOCK_AS_OF_HEADER = "Stock as of";
const STOCK_AS_OF = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

/** The check before Import: fills `file` on every matched row (both figures and what is behind them). Writes nothing. */
export async function describeRows(
  db: any,
  tenantId: string,
  rows: InventoryImportRow[],
  /** Each line's "Stock as of" cell. Anything a spreadsheet made of it, or none, makes the row an ordinary one. */
  asOf: Map<number, string>,
  { saved }: StockFilePage,
  zone: string,
): Promise<void> {
  const matched = rows.filter((r) => r.status === "set" || r.status === "unchanged");
  for (let i = 0; i < matched.length; i += 200) {
    const chunk = matched.slice(i, i + 200); // 200 products at a time keep a large file's read small
    const ids = chunk.map((r) => r.productId as string);
    const exported = chunk.map((r) => asOf.get(r.row) ?? "").map((t) => STOCK_AS_OF.test(t) && t);
    const first = Math.min(+saved, ...exported.flatMap((t) => (t ? Date.parse(t) : [])));
    // eslint-disable-next-line no-await-in-loop -- one read at a time
    const moves = await readMovesAfter(db, tenantId, ids, new Date(first));
    for (const [n, row] of chunk.entries()) {
      const [now, closing] = [row.fromPieces as number, row.toPieces as number];
      const mine = moves.filter((m) => m.productId === row.productId);
      row.file = withTime(closing, now, mine, saved, zone);
      const at = exported[n] && new Date(exported[n]);
      const since = at ? mine.filter((m) => m.at > at) : [];
      if (!at || roundQty(now - total(since)) !== closing) continue;
      const same = `The file says ${pieces(closing)}, the same as when it was exported.`;
      const kept = withTime(closing, now, mine, at, zone);
      if (kept.own) {
        row.file = kept; // counted since the export, also when the file was saved again after the count
      } else if (since.some((m) => m.kind !== "goods")) {
        row.file.own = "corrected";
        row.file.says.unshift(`${same} Stock was counted or corrected since: it's ${pieces(now)}.`);
      } else {
        const moved = movedWords(since, clockWords(at, zone));
        const says = `${same} Stock will be ${pieces(now)}: ${moved}. Are ${pieces(closing)} on the shelf now?`;
        row.file = { own: "goods", figure: now, says: now === closing ? [] : [says] };
      }
    }
  }
}
