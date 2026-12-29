import { toPieces, type StockLineUnits } from "@routeflow/pricing";
import {
  boxIntrosIn,
  introsAfter,
  introsAfterLine,
  packFactor,
  packIntrosByProduct,
  sizeBeforeFirstPack,
} from "../products/pack-intro-undo";
import {
  orderStockReference,
  packToday,
  writeLineFigures,
  type LineFigures,
} from "./line-stock-record";
import { loadLiveUnitsPerBoxByProduct } from "./live-pack-map";

/** Spread into every read whose lines go to a stock write: what the line knows of its own stock, and its day. */
export const LINE_STOCK_SELECT = { createdAt: true, outPieces: true, packAtSale: true } as const;

type Line = StockLineUnits & {
  id?: string;
  productId?: string | null;
  qty?: any;
  deliveredQty?: any;
  status?: string;
  createdAt?: Date | null;
  outPieces?: unknown;
  packAtSale?: number | null;
};

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * W-3345: the figures of an order's lines that aren't stored as they should be today. Reads only.
 *
 * - Sold as singles, and "Boxes" was answered since: the line counts in the size the answer gave, as its SALE rows do.
 * - Sold before the release (W-3357's proof): the order's own SALE rows add up to what its lines hold, so each line's
 *   pieces and size are known. A reopened order holds nothing: there the cancel's row is what its lines take again
 *   (`retaken`). Rows that say anything else prove nothing, and the line stays empty.
 */
export async function lineFigures(
  db: any,
  reference: string,
  lines: readonly Line[],
  retaken?: readonly Line[],
): Promise<LineFigures> {
  const figures: LineFigures = new Map();
  const asked = lines.filter(
    (l) =>
      l.id &&
      l.productId &&
      l.createdAt &&
      l.status !== "CANCELLED" &&
      (l.outPieces === null || l.packAtSale === 1),
  );
  if (asked.length === 0) return figures;
  const answers = await packIntrosByProduct(
    db,
    asked.map((l) => l.productId as string),
  );
  const packs = await loadLiveUnitsPerBoxByProduct(
    db,
    asked.map((l) => l.productId as string),
  );
  for (const l of asked) {
    if (l.packAtSale !== 1 || l.outPieces == null) continue;
    const boxes = boxIntrosIn(answers.get(l.productId as string) ?? []);
    const sold = { createdAt: l.createdAt as Date, unitsPerBox: l.packAtSale };
    const n = packFactor(introsAfterLine(boxes, sold, packs.get(l.productId as string)));
    if (n > 1)
      figures.set(l.id as string, { outPieces: round3(Number(l.outPieces) * n), packAtSale: n });
  }

  const old = asked.filter((l) => l.outPieces === null);
  if (old.length === 0) return figures;
  const rows: { productId: string; quantity: unknown; createdAt: Date }[] =
    await db.stockMovement.findMany({
      where: { reference, type: "SALE", productId: { in: old.map((l) => l.productId) } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { productId: true, quantity: true, createdAt: true },
    });
  for (const id of new Set(old.map((l) => l.productId as string))) {
    const live = packs.get(id);
    const boxes = boxIntrosIn(answers.get(id) ?? []);
    const taken = rows
      .filter((r) => r.productId === id)
      .map((r) => -Number(r.quantity) * packFactor(introsAfter(boxes, r.createdAt)));
    const out = round3(taken.reduce((sum, n) => sum + n, 0));

    const sizes = new Map<string | undefined, number | undefined>();
    for (const l of old)
      if (l.productId === id) sizes.set(l.id, sizeBeforeFirstPack(answers.get(id), l));
    const piecesOf = (l: Line, qty: unknown) =>
      toPieces({ ...l, unitsPerBox: sizes.get(l.id) ?? l.unitsPerBox }, qty, live);
    /** What the line holds; NaN, so never proved, for another line that doesn't know. */
    const holds = (l: Line) => {
      if (sizes.has(l.id)) return Math.max(piecesOf(l, l.qty), piecesOf(l, l.deliveredQty ?? 0));
      if (l.status === "CANCELLED" && !Number(l.deliveredQty)) return 0;
      return Number(figures.get(l.id as string)?.outPieces ?? l.outPieces ?? NaN);
    };
    const held = lines.filter((l) => l.productId === id);
    const before = round3(held.reduce((sum, l) => sum + holds(l), 0));
    const again = (retaken ?? []).filter((l) => l.productId === id);
    const after = round3(again.reduce((sum, l) => sum + piecesOf(l, l.qty), 0));
    const proved =
      before !== 0
        ? before === out
        : out === 0 && after > 0 && after === round3(-(taken.at(-1) ?? 0));
    if (!proved) continue;
    for (const l of held)
      if (sizes.has(l.id))
        figures.set(l.id as string, {
          outPieces: round3(holds(l)),
          packAtSale: sizes.get(l.id) ?? packToday(l.unitsPerBox, live),
        });
  }
  return figures;
}

/** The lines with their figures of today, stored too. */
export async function withLineFigures<L extends Line>(
  db: any,
  reference: string,
  lines: L[],
  retaken?: readonly Line[],
): Promise<L[]> {
  const figures = await lineFigures(db, reference, lines, retaken);
  await writeLineFigures(db, figures);
  return figures.size === 0 ? lines : lines.map((l) => ({ ...l, ...figures.get(l.id as string) }));
}

/**
 * A draft moves no stock, but one that was placed before still knows its size. A line that gets another product forgets
 * it; lines a saved list makes again take it over from the ones of the same product and pack, when those agree.
 */
export async function keepDraftSizes(
  db: any,
  orderId: string,
  held: Line[],
  final: Line[],
  recreated: boolean,
): Promise<void> {
  const before = held.filter((h) => h.packAtSale != null);
  if (before.length === 0) return;
  const sized = await withLineFigures(db, orderStockReference(orderId), before);
  const stays = new Set(final.map((f) => f.id));
  const figures: LineFigures = new Map();
  for (const f of final) {
    const same = sized.find((h) => h.id === f.id);
    const gone = sized.filter(
      (h) =>
        recreated &&
        !stays.has(h.id) &&
        h.productId === f.productId &&
        (h.unitsPerBox ?? null) === (f.unitsPerBox ?? null),
    );
    const size = gone[0]?.packAtSale;
    const takes = size != null && gone.every((h) => h.packAtSale === size);
    if (same ? same.productId !== f.productId : takes)
      figures.set(f.id as string, { outPieces: null, packAtSale: same ? null : (size as number) });
  }
  await writeLineFigures(db, figures);
}

/**
 * Before two orders are merged, for afterwards their SALE rows stand under two numbers and prove nothing. The lines given
 * take the figures at once; the merge stores them under its lock, once it has seen that no line changed since.
 */
export async function orderLineFigures(
  db: any,
  orders: readonly { id: string; lineItems: Line[] }[],
): Promise<LineFigures> {
  const all: LineFigures = new Map();
  for (const o of orders) {
    const figures = await lineFigures(db, orderStockReference(o.id), o.lineItems);
    for (const li of o.lineItems) Object.assign(li, figures.get(li.id as string));
    for (const [id, f] of figures) all.set(id, f);
  }
  return all;
}
