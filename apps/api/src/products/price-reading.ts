import { PIECE_LABEL, countsPieces, roundMoney } from "@routeflow/pricing";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import type { AuditActor } from "../audit/request-actor";
import { FAMILY_PRICE_COLUMNS, PRICE_SELECT } from "./family-price";
import { packConversionTooLargeError, type PackReading } from "./pack-intro";
import { writeCustomerCellLines } from "./price-audit";
import { lockProductRow } from "./product-catalog-sync";

/** The most a stored price holds (Decimal(10,2)). */
const PRICE_MAX = 99_999_999.99;
const sizeOf = (size: unknown): number => Math.max(1, Math.trunc(Number(size ?? 1)));

/**
 * W-3898: what the prices are read as when a save changes the box size; undefined when it doesn't. "box" keeps every number,
 * as a save without an answer always did. It is also what a "piece" becomes, never a refusal, from a person without price
 * rights and where a family's price is copied onto its recipe products, whatever box size those have.
 */
export async function priceReadingOf(
  tx: any,
  product: { id: string; tenantId: string | null; familyPriceOverride?: boolean | null },
  size: { from: unknown; to: unknown },
  /** The answer, when this person may set prices. */
  answer: PackReading | undefined,
  familyPricing: boolean,
): Promise<PackReading | undefined> {
  if (size.to === undefined || sizeOf(size.from) === sizeOf(size.to)) return undefined;
  if (answer !== "piece") return "box";
  if (!familyPricing || product.familyPriceOverride) return "piece";
  const { id, tenantId } = product;
  const where = { tenantId, OR: [{ productId: id }, { familyProductId: id }] };
  return (await tx.recipe.findFirst({ where, select: { id: true } })) ? "box" : "piece";
}

/** W-3965: the newest price time on a sale or quote line by the box that stores this size already; null: none. One read, by product. */
async function boxUsedAt(tx: any, productId: string, size: number) {
  const [found] = await tx.$queryRaw`
    SELECT MAX(at) AS "usedAt" FROM (
      SELECT COALESCE("pricedAt", "createdAt") AS at FROM "OrderItem" WHERE "productId" = ${productId} AND "unitsPerBox" = ${size} AND "unitLabel" IS NULL
      UNION ALL SELECT COALESCE("pricedAt", "createdAt") FROM "InvoiceItem" WHERE "productId" = ${productId} AND "unitsPerBox" = ${size} AND "unitLabel" IS NULL
      UNION ALL SELECT "createdAt" FROM "EstimateItem" WHERE "productId" = ${productId} AND "unitsPerBox" = ${size} AND "unitLabel" IS NULL) l`;
  return found?.usedAt;
}

/**
 * W-3965: the row of a changed box size, so a price remembered from before can tell which box it was for. `piece` is what the
 * answer "for one piece" adds; without it the prices were for a box, or nobody was asked. No row when the size isn't sent or
 * stays. In the caller's transaction; `from` was read under the product's row lock.
 */
export async function recordBoxSize(
  tx: any,
  /** `prices`: the answer about the prices, as sent; only "box" is kept (W-3985). */
  change: { tenantId: string; productId: string; from: unknown; to: unknown; prices?: unknown },
  { userId, impersonatedBy }: AuditActor,
  piece?: Record<string, unknown>,
): Promise<void> {
  const { tenantId, productId } = change;
  const [from, to] = [sizeOf(change.from), sizeOf(change.to)];
  if (change.to === undefined) return;
  const mark = (action: string, meta: object) =>
    tx.auditLog.create({
      data: {
        tenantId,
        userId,
        impersonatedBy,
        action,
        entityType: "Product",
        entityId: productId,
        meta,
      },
    });
  // W-3985: a size typed as 1 is no box, but bills made meanwhile store a 1 of their own
  const was = change.from ?? null;
  if (was !== change.to && (was === 1 || change.to === 1))
    await mark(AUDIT_ACTIONS.PRODUCT_BOX_SIZE_ONE, { from: was, to: change.to });
  if (from === to) return;
  const { PRODUCT_PRICES_PER_PIECE, PRODUCT_BOX_SIZE_CHANGED } = AUDIT_ACTIONS;
  const usedAt = await boxUsedAt(tx, productId, to);
  await mark(piece ? PRODUCT_PRICES_PER_PIECE : PRODUCT_BOX_SIZE_CHANGED, {
    from,
    to,
    usedAt,
    ...(change.prices === "box" && { prices: "box" }),
    ...piece,
  });
}

/**
 * W-3898: the prices were for one piece, so a piece costs the same in the new box: 0.50 is 12.00 for a box of 24, and 12.00
 * is 6.00 when 24 becomes 12. The product's prices go into the caller's `data` (one typed in this save stays), its
 * customers' box prices are rewritten, and every standing order and recurring line keeps its pieces and its amount: 10 stays
 * 10 pieces, 10 boxes of 24 become 240. All in the caller's transaction, under the product's row lock.
 */
export async function applyPiecePrices(
  tx: any,
  product: { tenantId: string; productId: string; readAt?: Date },
  size: { from: unknown; to: unknown },
  data: Record<string, unknown>,
  actor: AuditActor,
): Promise<void> {
  const { tenantId, productId } = product;
  const [from, to] = [sizeOf(size.from), sizeOf(size.to)];
  const priced = (value: unknown): number => {
    const price = roundMoney((Number(value) * to) / from);
    if (price > PRICE_MAX) throw packConversionTooLargeError();
    return price;
  };
  await lockProductRow(tx, tenantId, productId);
  const stored = await tx.product.findUniqueOrThrow({
    where: { id: productId },
    select: { ...PRICE_SELECT, updatedAt: true, unitsPerBox: true },
  });
  // W-3965: the variants table changed the size meanwhile: these prices start from the size this person saw, so it goes back first.
  const back = { from: stored.unitsPerBox, to: size.from ?? null };
  await recordBoxSize(tx, { tenantId, productId, ...back }, actor);
  // The product's time this answer replaces (a first box size has written the row by now, so its caller hands it over). The
  // answer's own time is always later, also after a write by a server whose clock is ahead.
  const readAt = product.readAt ?? stored.updatedAt;
  data.updatedAt = new Date(Math.max(Date.now(), stored.updatedAt.getTime() + 1));
  for (const column of FAMILY_PRICE_COLUMNS) {
    const sent = data[column];
    // a form sends its prices back unchanged: only another number was typed
    const typed = sent !== undefined && (sent === null || Number(sent) !== Number(stored[column]));
    if (!typed && stored[column] != null) data[column] = priced(stored[column]);
  }

  const cells = await tx.customerUnitPrice.findMany({
    where: { tenantId, productId, unitRef: "pack" },
  });
  const moves = cells.map((c: { id: string; customerId: string; price: unknown }) => ({
    id: c.id,
    customerId: c.customerId,
    unit: to > 1 ? "Box" : PIECE_LABEL,
    from: Number(c.price),
    to: priced(c.price),
  }));
  for (const move of moves) {
    // eslint-disable-next-line no-await-in-loop -- one transaction, one statement at a time
    await tx.customerUnitPrice.update({ where: { id: move.id }, data: { price: move.to } });
  }
  await writeCustomerCellLines(tx, tenantId, productId, moves, actor);

  const standing = await tx.orderTemplateItem.updateMany({
    where: { tenantId, productId, unitLabel: null },
    data: { qty: { multiply: from }, unitLabel: PIECE_LABEL },
  });
  const recurring = await tx.recurringInvoiceItem.findMany({
    where: { tenantId, productId, OR: [{ unitLabel: null }, { unitLabel: PIECE_LABEL }] },
  });
  for (const line of recurring) {
    // eslint-disable-next-line no-await-in-loop -- as above
    await tx.recurringInvoiceItem.update({
      where: { id: line.id },
      data: {
        unitPrice: priced(line.unitPrice),
        ...(countsPieces(line) ? {} : { qty: { multiply: from }, unitLabel: PIECE_LABEL }),
      },
    });
  }
  await recordBoxSize(tx, { tenantId, productId, ...size }, actor, {
    readAt: readAt.toISOString(),
    list: data.pricePerUnit,
    customerPrices: moves.length,
    standingLines: standing.count,
    recurringLines: recurring.length,
  });
}

/**
 * A scheduled run loads every list first, then reads the products live. So it takes the lines as they are stored NOW, read
 * with (or after) the products: a box size answered "for one piece" in between has changed them too. Only products the run
 * already checked; a list with none of them left runs as it was loaded.
 */
export function linesAsStored<L extends { productId: string | null; suspendedAt?: Date | null }>(
  loaded: L[],
  stored: L[],
): L[] {
  const checked = new Set(loaded.map((line) => line.productId));
  const now = stored.filter((line) => checked.has(line.productId) && !line.suspendedAt);
  return now.length > 0 ? now : loaded;
}

/**
 * A list save deletes its lines and then points new ones at their products; a "piece" answer holds the product and then wants
 * the lines. So a list save takes its products first. KEY SHARE is what the new lines take anyway: an ordinary sale does not wait for it.
 */
export async function lockProductsForList(
  tx: any,
  tenantId: string,
  productIds: Array<string | null | undefined>,
): Promise<void> {
  const ids = productIds.filter(Boolean);
  if (ids.length > 0)
    await tx.$queryRaw`SELECT "id" FROM "Product" WHERE "tenantId" = ${tenantId} AND "id" = ANY(${ids}::text[]) ORDER BY "id" FOR KEY SHARE`;
}
