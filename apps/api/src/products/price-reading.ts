import { PIECE_LABEL, countsPieces, roundMoney } from "@routeflow/pricing";
import type { PriceQuestion } from "@routeflow/types";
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
  /** Each price of the old box and of the new one, for the audit row: what a line's list price is looked up in. */
  const [before, after] = [new Set<number>(), new Set<number>()];
  await lockProductRow(tx, tenantId, productId);
  const stored = await tx.product.findUniqueOrThrow({
    where: { id: productId },
    select: { ...PRICE_SELECT, updatedAt: true },
  });
  // The product's time this answer replaces (a first box size has written the row by now, so its caller hands it over). The
  // answer's own time is always later, also after a write by a server whose clock is ahead.
  const readAt = product.readAt ?? stored.updatedAt;
  data.updatedAt = new Date(Math.max(Date.now(), stored.updatedAt.getTime() + 1));
  data.priceRevision = { increment: 1 }; // the price grid's Undo from before the answer asks first
  for (const column of FAMILY_PRICE_COLUMNS) {
    const sent = data[column];
    // a form sends its prices back unchanged: only another number was typed
    const typed = sent !== undefined && (sent === null || Number(sent) !== Number(stored[column]));
    if (!typed && stored[column] != null) data[column] = priced(stored[column]);
    if (stored[column] != null) before.add(Number(stored[column]));
    if (data[column] != null) after.add(Number(data[column]));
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
    before.add(move.from);
    after.add(move.to);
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
  await tx.auditLog.create({
    data: {
      tenantId,
      userId: actor.userId ?? null,
      impersonatedBy: actor.impersonatedBy ?? null,
      action: AUDIT_ACTIONS.PRODUCT_PRICES_PER_PIECE,
      entityType: "Product",
      entityId: productId,
      meta: {
        from,
        to,
        readAt: readAt.toISOString(),
        before: [...before],
        after: [...after],
        customerPrices: moves.length,
        standingLines: standing.count,
        recurringLines: recurring.length,
      },
    },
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
 * W-3898: a list window's lines, moved on by every "for one piece" answer given since it read their product, as
 * `applyPiecePrices` moved the stored ones: 10 typed while it was sold one by one stays 10 pieces. An answer "for a box"
 * changes no line. Waits for an answer being saved.
 *
 * Not the answer's new box size: the window is from before it, whatever price was changed by hand since. That same size (12 to
 * 24 and back to 12): the product's time tells. A window that read the product as it stands now missed no answer, also when
 * the product was last written by a server whose clock is behind.
 */
export async function linesSinceRead<
  L extends {
    productId?: string | null;
    qty: number;
    unitPrice?: number;
    unitLabel?: string | null;
    productUpdatedAt?: string;
    productUnitsPerBox?: number | null;
  },
>(tx: any, tenantId: string | null, lines: L[]): Promise<L[]> {
  const ids = lines.flatMap((l) => (l.productId && l.productUpdatedAt ? [l.productId] : []));
  if (ids.length === 0) return lines;
  const products = await lockProductsForList(tx, tenantId as string, ids);
  const now = new Map(products.map((p) => [p.id, p.updatedAt.getTime()]));
  const action = AUDIT_ACTIONS.PRODUCT_PRICES_PER_PIECE;
  type Answer = { productId: string; at: Date; from: number; to: number; readAt: string };
  const answers: Answer[] = await tx.$queryRaw`
    SELECT "entityId" AS "productId", "createdAt" AS "at", ("meta"->>'from')::int AS "from",
           ("meta"->>'to')::int AS "to", "meta"->>'readAt' AS "readAt"
    FROM "AuditLog"
    WHERE "tenantId" = ${tenantId} AND "entityType" = 'Product' AND "entityId" = ANY(${ids}::text[]) AND "action" = ${action}
    ORDER BY "createdAt"`;
  return lines.map((sent) => {
    if (!sent.productId || !sent.productUpdatedAt) return sent;
    const read = Date.parse(sent.productUpdatedAt);
    if (read === now.get(sent.productId)) return sent;
    const size = sent.productUnitsPerBox; // null: no box; undefined: not sent, so it can't tell
    let line = sent;
    let older = false; // than this answer, and so than every later one
    for (const { productId, at, from, to, readAt } of answers) {
      if (productId !== sent.productId) continue;
      const replaced = Date.parse(readAt);
      older ||=
        read === replaced ||
        (size !== undefined && read < (sizeOf(size) === to ? replaced : at.getTime()));
      if (!older) continue;
      if (!countsPieces(line)) line = { ...line, qty: line.qty * from, unitLabel: PIECE_LABEL };
      if (line.unitPrice != null)
        line = { ...line, unitPrice: roundMoney((line.unitPrice * to) / from) };
    }
    return line;
  });
}

/** W-3898: what else hangs on this product's prices, for the window that asks what they were for. */
export async function loadPriceQuestion(
  db: any,
  product: { id: string; tenantId: string | null; category?: string | null },
  familyPricing: boolean,
  promotions: boolean,
): Promise<PriceQuestion> {
  const { id: productId, tenantId, category } = product;
  const customer = { select: { businessName: true } };
  const live = { customer: { deletedAt: null } };
  const standing = await db.orderTemplateItem.findFirst({
    where: { tenantId, productId, unitLabel: null, template: live },
    include: { template: { select: { customer } } },
  });
  const recurring: any[] = await db.recurringInvoiceItem.findMany({
    where: { tenantId, productId, recurringInvoice: live },
    orderBy: { unitPrice: "asc" },
    include: { recurringInvoice: { select: { customer } } },
  });
  const cell = await db.customerUnitPrice.findFirst({
    where: { tenantId, productId, unitRef: "pack", price: { gt: 0 }, ...live },
    orderBy: { price: "asc" },
    include: { customer },
  });
  const now = new Date();
  const running = { isActive: true, startsAt: { lte: now }, endsAt: { gte: now } };
  const scopes = [{ scope: "ALL" }, { scope: "PRODUCTS", products: { some: { productId } } }];
  const byCategory = category ? [{ scope: "CATEGORY", category }] : [];
  const promotion =
    promotions &&
    (await db.promotion.findFirst({
      where: {
        tenantId,
        type: { in: ["FIXED", "BUY_N_GET_M"] },
        ...running,
        OR: [...scopes, ...byCategory],
      },
      orderBy: { type: "asc" },
    }));
  const line = standing ?? recurring.find((l) => !l.unitLabel);
  const agreed = recurring.find((l) => Number(l.unitPrice) > 0);
  const own = [cell, agreed]
    .filter(Boolean)
    .map((row) => ({ row, price: Number(row.price ?? row.unitPrice) }))
    .sort((a, b) => a.price - b.price)[0];
  const named = (row: any) => ({
    customer: (row.template ?? row.recurringInvoice ?? row).customer.businessName,
    kind: row.template
      ? "standing order"
      : row.recurringInvoice
        ? "recurring invoice"
        : "price list",
  });
  // any change of size: only whether a "piece" answer counts for this product
  const reading = await priceReadingOf(db, product, { from: 1, to: 2 }, "piece", familyPricing);
  return {
    perPiece: reading === "piece",
    list: line ? { ...named(line), qty: Number(line.qty) } : null,
    own: own ? { ...named(own.row), price: own.price } : null,
    promotion: promotion
      ? { name: promotion.name, value: promotion.type === "FIXED" ? Number(promotion.value) : 0 }
      : null,
  };
}

/**
 * A list save deletes its lines and then points new ones at their products; a "piece" answer holds the product and then wants
 * the lines. So a list save takes its products first. KEY SHARE is what the new lines take anyway: an ordinary sale does not wait for it.
 */
export async function lockProductsForList(
  tx: any,
  tenantId: string,
  productIds: Array<string | null | undefined>,
): Promise<Array<{ id: string; updatedAt: Date }>> {
  const ids = productIds.filter(Boolean);
  if (ids.length === 0) return [];
  return tx.$queryRaw`SELECT "id", "updatedAt" FROM "Product" WHERE "tenantId" = ${tenantId} AND "id" = ANY(${ids}::text[]) ORDER BY "id" FOR KEY SHARE`;
}
