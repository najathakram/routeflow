import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { lockProductsForStock } from "../common/product-locks";
import type { StockLineUnits } from "@routeflow/pricing";

/**
 * W-3008: the size a PLAIN order line was sold in, read from its product's pack history.
 *
 * A plain line (no split, no snapshot, no unit) stores only a quantity, and its size used to be read off TODAY's pack: 4
 * singles came back as 96 pieces once the product became a pack of 24. Every pack change of an existing product now leaves
 * one audit row, `product.pack_introduced` (pack-intro-apply.ts) or `product.pack_changed` (here), written in the change's
 * own transaction under the product lock. A line's size is today's pack, unless the pack changed after the line was
 * written: then it is the pack from BEFORE the first change after it, times every later "these were boxes" answer (that
 * answer counts the goods the line holds in new, smaller pieces). `pack-history-writers.census.spec.ts` pins every writer.
 */
const PACK_ACTIONS = [
  AUDIT_ACTIONS.PRODUCT_PACK_INTRODUCED,
  AUDIT_ACTIONS.PRODUCT_PACK_CHANGED,
] as string[];

/** A blank, 0 or 1 pack all mean "sold singly". */
export const packSizeOf = (pack: unknown): number => Math.max(Number(pack ?? 1) || 1, 1);

/** A line with nothing of its own to size it by: only the product's pack can. */
export const isPlainLine = (li: StockLineUnits): boolean =>
  li.unitsPerBox == null &&
  li.boxes == null &&
  li.pieces == null &&
  !(typeof li.unitLabel === "string" && li.unitLabel.trim() !== "");

/** A line counted in selling units, whether it stored its pack or not. */
export const countsUnits = (li: StockLineUnits): boolean =>
  isPlainLine({ ...li, unitsPerBox: null });

export interface PackChange {
  at: Date;
  /** The newest line of the product when the pack changed; null on a row from before W-3008 (its own date decides). */
  linesUntil: Date | null;
  from: number;
  to: number;
  /** What the answer multiplies the goods already sold by: the new pack when they "were boxes", else 1. */
  factor: number;
}

/**
 * When a pack row is written, by the clock of the LINES and not of this server: two servers' clocks differ by some
 * milliseconds, so a sale just before the change could carry a later date than the change itself. Read under the product
 * lock, which a line insert also needs, so every line of the old pack is here. No tenant filter on purpose: an old line's
 * tenant may be null, and the caller locked this product by tenant. The row's own date never goes before the last pack row.
 */
export async function packRowClock(
  tx: any,
  productId: string,
): Promise<{ createdAt: Date; linesUntil: string }> {
  const [newest]: { at: Date | null }[] =
    await tx.$queryRaw`SELECT max("createdAt") AS at FROM "OrderItem" WHERE "productId" = ${productId}`;
  const last = await tx.auditLog.findFirst({
    where: { entityType: "Product", entityId: productId, action: { in: PACK_ACTIONS } },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  return {
    createdAt: new Date(Math.max(Date.now(), last ? last.createdAt.getTime() + 1 : 0)),
    linesUntil: (newest?.at ?? new Date(0)).toISOString(),
  };
}

/**
 * Call BEFORE the write, in its transaction, at every door that changes an existing product's pack and does not go through
 * `applyPackIntroduction`. Takes the product's stock lock, reads the pack it replaces, and writes one row when it moves.
 */
export async function recordPackChange(
  tx: any,
  input: { tenantId: string; productId: string; to: unknown; actorId?: string | null },
): Promise<void> {
  const { tenantId, productId } = input;
  // FOR UPDATE: a sale still being saved must be in `linesUntil` (W-2949 lets its line past the weaker lock)
  await lockProductsForStock(tx, tenantId, [productId], { forUpdate: true });
  const stored = await tx.product.findUnique({
    where: { id: productId },
    select: { unitsPerBox: true },
  });
  const from = packSizeOf(stored?.unitsPerBox);
  const to = packSizeOf(input.to);
  if (!stored || from === to) return;
  const { createdAt, linesUntil } = await packRowClock(tx, productId);
  await tx.auditLog.create({
    data: {
      tenantId,
      userId: input.actorId ?? null,
      action: AUDIT_ACTIONS.PRODUCT_PACK_CHANGED,
      entityType: "Product",
      entityId: productId,
      meta: { from, to, linesUntil },
      createdAt,
    },
  });
}

/** Every pack change of these products, oldest first. One query, on `(entityType, entityId)`. */
export async function packHistoryOf(
  db: any,
  productIds: readonly string[],
): Promise<Map<string, PackChange[]>> {
  const history = new Map<string, PackChange[]>();
  const ids = [...new Set(productIds)];
  if (ids.length === 0) return history;
  const rows: {
    entityId: string;
    createdAt: Date;
    meta: { from?: unknown; to?: unknown; reading?: unknown; linesUntil?: string } | null;
  }[] = await db.auditLog.findMany({
    where: { entityType: "Product", entityId: { in: ids }, action: { in: PACK_ACTIONS } },
    orderBy: { createdAt: "asc" },
    select: { entityId: true, createdAt: true, meta: true },
  });
  for (const r of rows) {
    const change: PackChange = {
      at: r.createdAt,
      linesUntil: r.meta?.linesUntil ? new Date(r.meta.linesUntil) : null,
      from: packSizeOf(r.meta?.from),
      to: packSizeOf(r.meta?.to),
      factor: r.meta?.reading === "box" ? packSizeOf(r.meta?.to) : 1,
    };
    history.set(r.entityId, [...(history.get(r.entityId) ?? []), change]);
  }
  return history;
}

/**
 * Where in `history` the first change after `lineAt` is, or -1: the pack from before it is what the line was sold in.
 * Before W-3008 clearing a pack left no row. So a row that doesn't start where the row before it ended has an unseen change
 * ahead of it, and can't say what the line was sold in: it is passed over for the next row.
 */
export function firstChangeAfter(
  history: readonly PackChange[] | undefined,
  lineAt: Date | string,
): number {
  const at = new Date(lineAt).getTime();
  return (history ?? []).findIndex(
    (c, i) =>
      (c.linesUntil ? at <= c.linesUntil.getTime() : at < c.at.getTime()) &&
      (i === 0 || history![i - 1].to === c.from),
  );
}

/** The size of a plain line written at `lineAt`, or null when the pack has not changed since: today's pack is its size. */
export function ownPackAt(
  history: readonly PackChange[] | undefined,
  lineAt: Date | string,
): number | null {
  const first = firstChangeAfter(history, lineAt);
  if (first < 0) return null;
  return history!.slice(first).reduce((size, c) => size * c.factor, history![first].from);
}

export type DatedLine = StockLineUnits & {
  id?: string | null;
  productId?: string | null;
  createdAt?: Date | string | null;
};

/** The plain, dated lines whose product's pack ever changed, each with those changes. No such line, no query. */
export async function historyOfPlain<L extends DatedLine>(
  db: any,
  lines: readonly L[],
  counts = isPlainLine,
  forReturn = false,
): Promise<Array<[L, PackChange[]]>> {
  const found = await changedPacks(db, lines, counts);
  const merged = await mergedRows(db, found);
  const loose = forReturn ? await looselyBilled(db, found) : merged;
  return found.filter(([li]) => !merged.has(li.id) && !loose.has(li.id));
}

/** W-3157: a bill row that names no order line has no certain size, so a return of that product counts as it always did. */
async function looselyBilled(db: any, found: readonly [DatedLine, PackChange[]][]) {
  if (found.length === 0) return new Set<unknown>();
  const lines: any[] = await db.orderItem.findMany({
    where: { id: { in: found.flatMap(([li]) => li.id ?? []) } },
    select: { id: true, orderId: true, productId: true },
  });
  const rows: any[] = await db.invoiceItem.findMany({
    where: {
      orderItemId: null,
      productId: { in: lines.map((l) => l.productId) },
      invoice: { orderId: { in: lines.map((l) => l.orderId) } },
    },
    select: { productId: true, invoice: { select: { orderId: true } } },
  });
  const loose = new Set(rows.map((r) => `${r.invoice.orderId}|${r.productId}`));
  return new Set<unknown>(
    lines.filter((l) => loose.has(`${l.orderId}|${l.productId}`)).map((l) => l.id),
  );
}

/**
 * W-3157: from here on every change of a pack is on record. Before, a pack could be taken off or changed without a trace, so what
 * an older line was sold in is not certain, and it counts as it always did. Later than the release, never earlier.
 */
const everyChangeKeptSince = () =>
  new Date(process.env.PACK_HISTORY_SINCE ?? "2026-12-30T00:00:00Z");

async function changedPacks<L extends DatedLine>(
  db: any,
  lines: readonly L[],
  counts = isPlainLine,
) {
  const since = everyChangeKeptSince();
  const dated = lines.filter(
    (li) => li.productId && li.createdAt && new Date(li.createdAt) >= since && counts(li),
  );
  const history = await packHistoryOf(
    db,
    dated.map((li) => li.productId as string),
  );
  return dated.flatMap((li): Array<[L, PackChange[]]> => {
    const changes = history.get(li.productId as string);
    return changes ? [[li, changes]] : [];
  });
}

/**
 * W-3157: before W-3008, packs sold after a product became a pack joined the older line of singles: one row of 6 for 4 singles
 * and 2 packs of 24. No one size reads it, so it keeps the reading it always had. The order's stock rows (4, then 48) tell it.
 */
async function mergedRows(db: any, found: readonly [DatedLine, PackChange[]][]) {
  const merged = new Set<unknown>();
  const firsts = found.map(([li, h]) => [li.id, h[firstChangeAfter(h, li.createdAt!)]] as const);
  const first = new Map(firsts.filter(([id, c]) => id && c?.from === 1 && c.to > 1));
  if (first.size === 0) return merged;
  const rows: any[] = await db.orderItem.findMany({
    where: { id: { in: [...first.keys()] } },
    select: { id: true, orderId: true, productId: true, qty: true, deliveredQty: true },
  });
  const sales: any[] = await db.stockMovement.findMany({
    where: { type: "SALE", reference: { in: rows.map((r) => `ORDER:${r.orderId}`) } },
    select: { reference: true, productId: true, quantity: true, createdAt: true },
  });
  for (const r of rows) {
    const { at, to } = first.get(r.id)!;
    const qty = Math.max(Number(r.qty), Number(r.deliveredQty)); // what left: a bill cut since lowers qty only
    const mine = sales.filter(
      (m) => m.reference === `ORDER:${r.orderId}` && m.productId === r.productId,
    );
    const out = (of: any[]) => of.reduce((n, m) => n - Number(m.quantity), 0);
    const packs = (out(mine) - qty) / (to - 1);
    const singly = out(mine.filter((m) => m.createdAt < at));
    if (packs > 0 && packs <= qty && Number.isInteger(packs) && singly < qty) merged.add(r.id);
  }
  return merged;
}

/**
 * The lines whose size is NOT today's pack, each with its own size. Only a plain, dated line can be one (a line not
 * stored yet has no date: it is sold at today's pack). No plain dated line, no query.
 * Read today's pack BEFORE this call: a change between the two reads then still finds its row, never the new pack alone.
 */
export async function ownPacksOf<L extends DatedLine>(
  db: any,
  lines: readonly L[],
  forReturn = false,
): Promise<Map<L, number>> {
  const own = new Map<L, number>();
  for (const [li, changes] of await historyOfPlain(db, lines, isPlainLine, forReturn)) {
    const size = ownPackAt(changes, li.createdAt as Date);
    if (size != null) own.set(li, size);
  }
  return own;
}

/** `lines` with each own size written where the piece conversion looks first (`unitsPerBox`). In memory only, never stored. */
export const atOwnPack = <L extends StockLineUnits>(
  lines: readonly L[],
  own: ReadonlyMap<L, number>,
): L[] => lines.map((li) => (own.has(li) ? { ...li, unitsPerBox: own.get(li) } : li));

/**
 * Puts `ownPack` on the lines whose size is not today's pack (`livePacks`, read BEFORE this call), so a step that folds a
 * quantity into a line can tell them apart. In place: the readers pass their own freshly read rows. W-3068: a taxed line sold
 * in another pack than today's gets `soldPack` too (sold-pack.ts): after a "these were boxes" answer only that one differs.
 */
export async function markOwnPack(
  db: any,
  lines: readonly (DatedLine & {
    trackedCategoryId?: string | null;
    ownPack?: number;
    soldPack?: number;
  })[],
  livePacks: ReadonlyMap<string, unknown>,
): Promise<void> {
  for (const [li, changes] of await historyOfPlain(db, lines)) {
    const live = packSizeOf(livePacks.get(li.productId as string));
    const own = ownPackAt(changes, li.createdAt as Date) ?? live;
    const sold = changes[firstChangeAfter(changes, li.createdAt as Date)]?.from ?? live;
    if (own !== live) li.ownPack = own;
    if (li.trackedCategoryId && sold !== live) li.soldPack = sold;
  }
}
