import { randomUUID } from "crypto";
import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { piecesPerQtyOf } from "../credit-notes/line-credit-headroom";
import { markInvoiceSoldPack } from "../products/sold-pack";
import { carryProductCategoryLabels } from "./invoice-line-grouping";
import { displayLineDescription, LINE_NAME_PRODUCT_SELECT } from "./invoice-line-name";

/**
 * B297 PR4 (SA-734r2 R6): which of a draft's existing InvoiceItem rows a rebuild may KEEP in place. B1600: every
 * order-derived rebuild (sibling, resync, order reconcile) goes through `rebuildKeptItems`.
 *
 * `rebuildSiblingDrafts` used to delete every order-derived line and re-create it under a NEW id, so the
 * regulated ledger's `invoiceItemId` pointers (void, price correction, the return bridge all key on it) could
 * only be re-written by reversing and re-booking every line. A line whose LEDGER-RELEVANT shape (the columns
 * a SALE row is derived from: product, category, qty, split, pack, unit, subtotal and category tax) is
 * unchanged is now kept as the SAME row, with any other changed column (a note, a description, a price
 * label) written in place: its ledger rows stay valid, and a ledger re-sync of it writes nothing
 * (`RegulatedLedgerService.syncInvoiceEntries`). A line whose ledger-relevant shape changed is deleted and
 * re-created exactly as before, so it gets its one REVERSAL + SALE pair. B1594: its credit-note items and return items
 * follow it to the new row (`rebuildKeptItems`), so the line's credit headroom still counts them.
 *
 * Matched on `orderItemId` (the stable identity of an order-derived line). A line the rebuild writes with a
 * nested object (a composition line's `components`) is never kept: it is re-created as before.
 */
export function splitKeptItems(
  existing: Array<Record<string, any>>,
  itemsData: Array<Record<string, any>>,
): {
  keepIds: string[];
  /** Kept rows whose non-ledger columns changed: written in place under the same id. */
  updates: Array<{ id: string; data: Record<string, any> }>;
  create: Array<Record<string, any>>;
} {
  const used = new Set<string>();
  const keepIds: string[] = [];
  const updates: Array<{ id: string; data: Record<string, any> }> = [];
  const create: Array<Record<string, any>> = [];
  for (const data of itemsData) {
    const match =
      data.orderItemId && !hasNested(data)
        ? existing.find(
            (e) =>
              !used.has(e.id) && e.orderItemId === data.orderItemId && sameLedgerShape(e, data),
          )
        : undefined;
    if (!match) {
      create.push(data);
      continue;
    }
    used.add(match.id);
    keepIds.push(match.id);
    // SA-1081: a stored bare variant name is the same name as what the rebuild composed. Reads compose it, and a
    // rewrite would show an untouched sent invoice as changed since sent.
    const next =
      displayLineDescription(match.description, match.product) === data.description
        ? { ...data, description: match.description }
        : data;
    if (!sameLine(match, next)) updates.push({ id: match.id, data: next });
  }
  return { keepIds, updates, create };
}

/** The columns a regulated SALE row is derived from (`toSaleLedgerLines`): equal => the ledger rows stay valid. */
const LEDGER_KEYS = [
  "productId",
  "trackedCategoryId",
  "trackedSubcategoryId",
  "qty",
  "boxes",
  "pieces",
  "unitsPerBox",
  "unitLabel",
  "subtotal",
  "categoryTaxAmount",
] as const;

/**
 * SA-938: a Prisma nested (relation) write is always an object, so a value is nested when it is an object other
 * than a Date or a Decimal, or an array holding any such object. A top-level array of primitives (a scalar list
 * such as `restrictionOverrideRuleIds`, null elements allowed) is a VALUE: compared element-wise, never nested.
 */
export function isNestedWrite(v: unknown): boolean {
  if (Array.isArray(v)) return v.some((e) => isObjectWrite(e));
  return isObjectWrite(v);
}

function isObjectWrite(v: unknown): boolean {
  return (
    v != null &&
    typeof v === "object" &&
    !(v instanceof Date) &&
    typeof (v as { toNumber?: unknown }).toNumber !== "function"
  );
}

function hasNested(data: Record<string, any>): boolean {
  return Object.values(data).some(isNestedWrite);
}

function sameLedgerShape(row: Record<string, any>, data: Record<string, any>): boolean {
  // W-3068: storing the size the line already had (none = 1) books the same pieces, so it is no change.
  const shape = (v: Record<string, any>, k: string) =>
    k === "unitsPerBox" ? (v[k] ?? v.shelfPack ?? 1) : v[k];
  return LEDGER_KEYS.every((k) => k in row && same(shape(row, k), shape(data, k)));
}

const norm = (v: unknown): unknown => {
  if (v == null) return null;
  if (v instanceof Date) return v.getTime();
  if (typeof v === "object") {
    const d = v as { toNumber?: () => number };
    return typeof d.toNumber === "function" ? d.toNumber() : undefined; // any other object: not comparable
  }
  return v;
};

function same(x: unknown, y: unknown): boolean {
  // SA-938 MUST 2: a scalar list compares element-wise IN ORDER (a reorder, or NULL vs [], is a change: one
  // in-place write, never a rebuild, as no list is a LEDGER_KEY).
  if (Array.isArray(x) || Array.isArray(y)) {
    return (
      Array.isArray(x) &&
      Array.isArray(y) &&
      x.length === y.length &&
      x.every((e, i) => same(e, y[i]))
    );
  }
  const a = norm(x);
  const b = norm(y);
  if (a === undefined || b === undefined) return false;
  if (typeof a === "number" || typeof b === "number") return Number(a) === Number(b);
  return a === b;
}

function sameLine(row: Record<string, any>, data: Record<string, any>): boolean {
  return Object.entries(data).every(([k, v]) => k in row && same(row[k], v));
}

/**
 * B1595 M2 (R-1781, MF1): the qty axis of a line (boxes on a boxed selling-unit line, pieces otherwise: `piecesPerQtyOf`,
 * SA-401a), read the way the credit headroom reads it: the line's own snapshot first, then its product's pack. The product
 * rides on the stored side (`a.product`), and `b` is the SAME line after the edit, so it is read under that product too.
 * A plain "each" line (no snapshot) is axis 1, so "each to Case x12" is another axis and is refused, never converted.
 */
export const sameAxis = (a: Record<string, any>, b: Record<string, any>): boolean =>
  piecesPerQtyOf(atOwnSize(a)) ===
  piecesPerQtyOf(atOwnSize({ ...b, product: b.product ?? a.product }));

/** W-3068: a line that stored no pack is on the axis of its own size, like the line rebuilt from its order line. */
const atOwnSize = (li: Record<string, any>) => ({
  ...li,
  unitsPerBox: li.unitsPerBox ?? li.shelfPack,
});

/** An issued invoice keeps the text and suggested price it was sent with, on a line that is still the same order line and product. */
export function keepSentWording<T extends Record<string, any>>(
  lines: T[],
  stored: ReadonlyArray<Record<string, any>>,
): T[] {
  for (const line of lines as Array<Record<string, any>>) {
    if (!line.orderItemId || !line.productId) continue;
    const [was, second] = stored.filter(
      (r) => r.orderItemId === line.orderItemId && r.productId === line.productId,
    );
    // two rows for one line: no telling which text is this line's, so the order's stands
    if (second || !was?.invoice || was.invoice.status === "DRAFT") continue;
    line.description = displayLineDescription(was.description, was.product);
    if (same(was.unitLabel, line.unitLabel)) line.msrp = was.msrp ?? null;
  }
  return lines;
}

/** The slice of the Prisma client `rebuildKeptItems` writes through (the caller's transaction). */
interface KeptItemsDb {
  invoiceItem: {
    findMany: (args: {
      where: { invoiceId: string };
      include: {
        invoice: { select: { status: true } };
        product: { select: typeof LINE_NAME_PRODUCT_SELECT & { unitsPerBox: true } };
      };
    }) => Promise<Array<Record<string, any>>>;
    deleteMany: (args: { where: Record<string, any> }) => Promise<unknown>;
    update: (args: { where: { id: string }; data: Record<string, any> }) => Promise<unknown>;
  };
  creditNoteItem: {
    count: (args: { where: { invoiceItemId: string } }) => Promise<number>;
    updateMany: (args: {
      where: { invoiceItemId: string };
      data: { invoiceItemId: string };
    }) => Promise<unknown>;
  };
  returnItem: {
    count: (args: { where: { sourceInvoiceItemId: string } }) => Promise<number>;
    updateMany: (args: {
      where: { sourceInvoiceItemId: string };
      data: { sourceInvoiceItemId: string };
    }) => Promise<unknown>;
  };
}

/**
 * The draft rebuild's item step, in the caller's transaction: read the FULL stored rows, delete every line that is
 * neither an NSF fee (`nsfKeepIds`) nor KEPT (`splitKeptItems`), write the kept lines' other columns in place, and
 * return the lines to create under the draft update.
 *
 * B1594 (NEW-A): a deleted line with exactly ONE successor (a created line with its `orderItemId`) hands its credit-note
 * items and return items to it, under an id set here, so the credit headroom still counts them. With 0 or 2+ successors
 * the pointers stay put: IF-2a's uncited-credit rule then fails closed.
 */
export async function rebuildKeptItems(
  db: KeptItemsDb,
  invoiceId: string,
  nsfKeepIds: readonly string[],
  itemsData: Array<Record<string, any>>,
): Promise<Array<Record<string, any>>> {
  const existing = await db.invoiceItem.findMany({
    where: { invoiceId },
    include: {
      invoice: { select: { status: true } },
      product: { select: { ...LINE_NAME_PRODUCT_SELECT, unitsPerBox: true } }, // unitsPerBox: the axis fallback (sameAxis)
    },
  });
  await markInvoiceSoldPack(db, existing);
  // W-1485: a rebuilt line keeps the heading it was created under (the carry mutates and returns the same array)
  const kept = splitKeptItems(
    existing,
    keepSentWording(carryProductCategoryLabels(itemsData, existing), existing),
  );
  const gone = existing.filter((e) => !nsfKeepIds.includes(e.id) && !kept.keepIds.includes(e.id));
  const heirOf = (g: Record<string, any>) =>
    g.orderItemId ? kept.create.filter((c) => c.orderItemId === g.orderItemId) : [];
  // B1595 M2 (R-1781): refuse BEFORE any hand-over or delete. The throw is not reachable from the order door today (its judge
  // refuses first and `priorPack` keeps the pack); it covers the callers that skip that door (merge winner, delivered basis).
  for (const g of gone) {
    const heirs = heirOf(g);
    if (heirs.length !== 1 || sameAxis(g, heirs[0])) continue;
    const cited =
      (await db.creditNoteItem.count({ where: { invoiceItemId: g.id } })) +
      (await db.returnItem.count({ where: { sourceInvoiceItemId: g.id } }));
    if (cited === 0) continue; // nothing reads its qty: free to change unit
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT,
      message: "This change cuts an invoice line below what a credit memo or return already took.",
      invoiceId,
      uncited: false,
      invoiceItemId: g.id,
      orderItemId: g.orderItemId ?? null,
      productName: g.product?.name ?? g.description,
      by: "unit",
    });
  }
  for (const g of gone) {
    if (!g.orderItemId) continue;
    const heirs = heirOf(g);
    if (heirs.length !== 1) continue; // 0 or 2+: leave it; IF-2a's uncited rule fails closed
    heirs[0].id ??= randomUUID();
    const to = heirs[0].id as string;
    await db.creditNoteItem.updateMany({
      where: { invoiceItemId: g.id },
      data: { invoiceItemId: to },
    });
    await db.returnItem.updateMany({
      where: { sourceInvoiceItemId: g.id },
      data: { sourceInvoiceItemId: to },
    });
  }
  await db.invoiceItem.deleteMany({
    where: { invoiceId, id: { notIn: [...nsfKeepIds, ...kept.keepIds] } },
  });
  for (const u of kept.updates) await db.invoiceItem.update({ where: { id: u.id }, data: u.data });
  return kept.create;
}
