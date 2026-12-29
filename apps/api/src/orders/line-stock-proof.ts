import { toPieces, type StockLineUnits } from "@routeflow/pricing";
import {
  boxIntrosIn,
  introsAfter,
  introsAfterLine,
  isPlainLine,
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

/** The pack first: an answer saved between the two reads is then seen as an answer, never as a pack nobody answered for. */
async function readPacks(db: any, lines: readonly Line[]) {
  const ids = lines.flatMap((l) => l.productId ?? []);
  const packs = await loadLiveUnitsPerBoxByProduct(db, ids);
  return { packs, answers: await packIntrosByProduct(db, ids) };
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * W-3345: the figures of an order's lines that aren't stored as they should be today. Reads only.
 *
 * - Sold as singles, and "Boxes" was answered since: the line counts in the size the answer gave, as its SALE rows do.
 * - Sold before the release (W-3357's proof): the order's own SALE rows add up to what its lines hold, so each line's
 *   pieces and size are known. A reopened order holds nothing: there the cancel's row is what its lines take again
 *   (`retaken`). Rows that say anything else prove nothing, and the line stays empty.
 * - A pack answer newer than the line: figures that don't add up to the rows are emptied, and a size it leaves open isn't filled in.
 */
export async function lineFigures(
  db: any,
  reference: string,
  lines: readonly Line[],
  retaken?: readonly Line[],
  read?: Awaited<ReturnType<typeof readPacks>>,
): Promise<LineFigures> {
  const figures: LineFigures = new Map();
  const asked = lines.filter(
    (l) =>
      l.id &&
      l.productId &&
      l.createdAt &&
      (l.outPieces === null ? l.status !== "CANCELLED" : l.outPieces !== undefined),
  );
  if (asked.length === 0) return figures;
  const { packs, answers } = read ?? (await readPacks(db, asked));
  for (const l of asked) {
    if (l.packAtSale !== 1 || l.outPieces == null) continue;
    const boxes = boxIntrosIn(answers.get(l.productId as string) ?? []);
    const sold = { createdAt: l.createdAt as Date, unitsPerBox: l.packAtSale };
    const n = packFactor(introsAfterLine(boxes, sold, packs.get(l.productId as string)));
    if (n > 1)
      figures.set(l.id as string, { outPieces: round3(Number(l.outPieces) * n), packAtSale: n });
  }

  const answered = (l: Line) =>
    (answers.get(l.productId as string) ?? []).some((a) => a.at > (l.createdAt as Date));
  const old = asked.filter((l) => l.outPieces === null);
  const checked = asked.filter((l) => l.outPieces === null || answered(l));
  if (checked.length === 0) return figures;
  const rows: { productId: string; quantity: unknown; createdAt: Date }[] =
    await db.stockMovement.findMany({
      where: { reference, type: "SALE", productId: { in: checked.map((l) => l.productId) } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { productId: true, quantity: true, createdAt: true },
    });
  for (const id of new Set(checked.map((l) => l.productId as string))) {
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
      const unknown = l.status === "CANCELLED" && !Number(l.deliveredQty) ? 0 : NaN;
      return Number(figures.get(l.id as string)?.outPieces ?? l.outPieces ?? unknown);
    };
    const held = lines.filter((l) => l.productId === id);
    const before = round3(held.reduce((sum, l) => sum + holds(l), 0));
    const again = (retaken ?? []).filter((l) => l.productId === id);
    const after = round3(again.reduce((sum, l) => sum + piecesOf(l, l.qty), 0));
    if (before !== out)
      for (const l of checked)
        if (l.productId === id && l.outPieces !== null)
          figures.set(l.id as string, { outPieces: null, packAtSale: null });
    const proved =
      before !== 0
        ? before === out
        : out === 0 && after > 0 && after === round3(-(taken.at(-1) ?? 0));
    if (!proved) continue;
    for (const l of held)
      if (sizes.has(l.id) && (sizes.get(l.id) || !answered(l)))
        figures.set(l.id as string, {
          outPieces: round3(holds(l)),
          // A box split without a pack of its own: its rows prove the pieces, nothing says the size.
          packAtSale:
            sizes.get(l.id) ??
            (l.unitsPerBox == null && !isPlainLine(l) ? null : packToday(l.unitsPerBox, live)),
        });
  }
  return figures;
}

/**
 * Whether the figures of these lines say what the order's SALE rows say, both in today's pieces, per product; a product with
 * a line that doesn't know is left out. For the nightly check: an older server that sells or cuts without writing them (both
 * running during a release, or after a rollback) leaves them behind the rows.
 * RULE: after the release, after every rollback, and before anything reads `outPieces`, the lines of every order the
 * nightly check names LINE_STOCK or PIECES_OUT get both figures emptied. The next save that moves them, or a merge, fills them from the rows again.
 */
export async function figuresAddUp(db: any, reference: string, lines: readonly Line[]) {
  const nothingOut = (l: Line) => l.status === "CANCELLED" && !Number(l.deliveredQty);
  const unknown = new Set(
    lines.filter((l) => l.outPieces == null && !nothingOut(l)).map((l) => l.productId),
  );
  const asked = lines.filter((l) => l.productId && !unknown.has(l.productId));
  const ids = [...new Set(asked.map((l) => l.productId as string))];
  const figures = await lineFigures(db, reference, asked);
  const answers = await packIntrosByProduct(db, ids);
  const off = new Map<string, number>();
  const add = (id: string, n: number) => off.set(id, (off.get(id) ?? 0) + n);
  for (const l of asked)
    add(l.productId as string, Number(figures.get(l.id as string)?.outPieces ?? l.outPieces ?? 0));
  for (const r of await db.stockMovement.findMany({
    where: { reference, type: "SALE", productId: { in: ids } },
    select: { productId: true, quantity: true, createdAt: true },
  })) {
    const later = introsAfter(boxIntrosIn(answers.get(r.productId) ?? []), r.createdAt);
    add(r.productId, Number(r.quantity) * packFactor(later));
  }
  return [...off.values()].every((n) => round3(n) === 0);
}

/** The struck-off lines of `held` that are still on the order: a customer's save leaves them there, the office's doesn't. */
export async function struckLinesLeft(db: any, held: readonly Line[]): Promise<Set<string>> {
  const struck = held.filter((h) => h.status === "CANCELLED" && h.outPieces != null);
  if (struck.length === 0) return new Set();
  const left: { id: string }[] = await db.orderItem.findMany({
    where: { id: { in: struck.map((h) => h.id) } },
    select: { id: true },
  });
  return new Set(left.map((l) => l.id));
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
 * What the lines a saved list deleted had out (`gone`), plus what the save moved, on the lines of the same product it made
 * in their place (`added`): each its own count, the rest on the first, below 0 too, so the figures still add up to the SALE
 * rows. They keep the size the goods left in. Nothing is known when one of `gone` isn't, or when that size isn't sure: two
 * sizes, or a new line with another own pack whose goods wouldn't leave in that size today.
 */
export function handOnFigures(
  gone: readonly Line[],
  added: readonly Line[],
  save: { moved: number; live: unknown; draft?: boolean },
): LineFigures {
  const figures: LineFigures = new Map();
  if (added.length === 0 || (save.draft && gone.length === 0)) return figures;
  const nothingOut = (l: Line) => l.status === "CANCELLED" && !Number(l.deliveredQty);
  if (gone.some((l) => l.outPieces == null && !nothingOut(l))) return figures;
  let rest = save.moved + gone.reduce((sum, l) => sum + Number(l.outPieces ?? 0), 0);
  const sold = gone.filter((l) => Number(l.outPieces) || l.packAtSale != null);
  const packOf = (l: Line) => l.unitsPerBox ?? null;
  const samePack = sold.some((l) => added.some((f) => packOf(f) === packOf(l)));
  for (const f of added) {
    // A bill fills in a pack on a line sold without one, so with no equal pack at all the product decides.
    const from = samePack ? sold.filter((l) => packOf(l) === packOf(f)) : sold;
    const today = packToday(f.unitsPerBox, save.live);
    const size = from.length > 0 ? from[0].packAtSale : save.draft ? null : today;
    if (from.some((l) => l.packAtSale !== size || (packOf(l) !== packOf(f) && size !== today)))
      return new Map();
    const outPieces = save.draft ? 0 : toPieces(f, f.qty, size ?? save.live);
    figures.set(f.id as string, { outPieces, packAtSale: size ?? null });
    rest -= outPieces;
  }
  const first = figures.get(added[0].id as string)!;
  first.outPieces = round3(Number(first.outPieces) + rest);
  return figures;
}

/**
 * A draft moves no stock, but one that was placed before still knows its size and what its rows add up to. A line that
 * gets another product forgets both; lines a saved list makes again take them over.
 */
export async function keepDraftFigures(
  db: any,
  orderId: string,
  held: Line[],
  final: Line[],
  recreated: boolean,
): Promise<void> {
  const known = held.filter((h) => h.outPieces != null);
  if (known.length === 0) return;
  const figures: LineFigures = new Map();
  for (const f of final)
    if (known.some((h) => h.id === f.id && h.productId !== f.productId))
      figures.set(f.id as string, { outPieces: null, packAtSale: null });
  if (recreated) {
    const stays = new Set([...final.map((f) => f.id), ...(await struckLinesLeft(db, held))]);
    const heldIds = new Set(held.map((h) => h.id));
    // The new lines are in, and their key to the product keeps a "Boxes" answer waiting: nothing here goes stale.
    const all = await withLineFigures(db, orderStockReference(orderId), known);
    const gone = all.filter((h) => !stays.has(h.id));
    for (const id of new Set(gone.map((h) => h.productId)))
      for (const [line, own] of handOnFigures(
        gone.filter((h) => h.productId === id),
        final.filter((f) => f.productId === id && !heldIds.has(f.id)),
        { moved: 0, live: null, draft: true },
      ))
        figures.set(line, own);
  }
  await writeLineFigures(db, figures);
}

/**
 * Two orders merged: afterwards their SALE rows stand under two numbers and prove nothing, so each line the merge writes
 * gets its figures now; an old line it leaves alone stays empty. `lines` are the orders' lines as the merge's lock found them, `made` says which of them each line of the
 * merged order came from. Runs after the merge's writes: the key of a new line keeps a "Boxes" answer waiting. The pieces add
 * up, one unknown leaves the sum empty, and two sizes leave the size empty. The packs and the answers are read once: a fold
 * makes no new line, so nothing keeps an answer from being saved between the reads for two orders.
 */
export async function mergeLineFigures(
  db: any,
  lines: readonly (Line & { orderId: string })[],
  made: ReadonlyMap<string, readonly string[]>,
): Promise<void> {
  const own: LineFigures = new Map();
  for (const l of lines)
    own.set(l.id as string, {
      outPieces: l.outPieces == null ? null : Number(l.outPieces),
      packAtSale: l.packAtSale ?? null,
    });
  const read = await readPacks(db, lines);
  for (const id of new Set(lines.map((l) => l.orderId)))
    for (const [line, f] of await lineFigures(
      db,
      orderStockReference(id),
      lines.filter((l) => l.orderId === id),
      undefined,
      read,
    ))
      own.set(line, f);
  const sums: LineFigures = new Map();
  for (const [id, from] of made) {
    const all = from.map((l) => own.get(l) ?? { outPieces: null, packAtSale: null });
    const known = all.every((f) => f.outPieces != null);
    const size = all.every((f) => f.packAtSale === all[0].packAtSale) ? all[0].packAtSale : null;
    const outPieces = known ? round3(all.reduce((sum, f) => sum + Number(f.outPieces), 0)) : null;
    sums.set(id, { outPieces, packAtSale: size });
  }
  await writeLineFigures(db, sums);
}
