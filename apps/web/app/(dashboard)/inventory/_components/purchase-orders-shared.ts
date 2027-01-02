import {
  buildEditedPOLine,
  buildPOLine,
  derivedCaseCost,
  formatQtySplit,
  linePack,
  normalizeBoxesPieces,
  roundMoney,
  type POLineAmounts,
  type StoredPOLineRow,
} from "@routeflow/pricing";
import { unitsLabel } from "@/lib/stock-label";
import { displayProductName } from "@/lib/product-display";
import type {
  ChargeRow,
  PurchaseOrderBillLink,
  PurchaseOrderReceipt,
  PurchaseOrderStatus,
} from "@routeflow/types";

// Shared purchase-order types + pure line helpers, extracted verbatim from
// inventory/page.tsx (LANE-U step 3 prefactor — behaviour identical).

export interface Supplier {
  id: string;
  name: string;
  contactName?: string;
  phone?: string;
  email?: string;
  isActive: boolean;
}

/** W-1477 S2b: the shared server enum mirror, never a local union (a new status reaches every switch). */
export type POStatus = PurchaseOrderStatus;

/**
 * A line as `GET /inventory/purchase-orders[/:id]` actually returns it — the raw
 * Prisma `PurchaseOrderItem` row (no controller/serializer mapping exists), so
 * the quantity fields are `qtyOrdered`/`qtyReceived` (never `qty`/`receivedQty`)
 * and the name comes from the included `product` relation, which the LIST
 * endpoint does NOT include. Every Decimal column arrives as a numeric STRING —
 * always `Number()` before arithmetic or `unitsLabel`.
 */
export interface POItem {
  id: string;
  productId: string;
  product?: {
    id: string;
    name: string;
    unit: string;
    unitsPerBox?: number | null;
    currentStock?: number | string | null;
    /** Family linkage (the detail read selects it) so the name composes without the active-only catalog. */
    parentProductId?: string | null;
    variantName?: string | null;
    nameIsWhole?: boolean;
    parent?: { name: string } | null;
  } | null;
  qtyOrdered: number | string;
  qtyReceived: number | string;
  /** Detail read only (W-3632): boxes or pieces, nobody said; the line takes no more than was ordered. */
  unitUnknown?: boolean;
  /** Both arrive as null when the order says `costVisible: false`: show a dash first (`costHidden(po)`), never read them as 0. */
  unitCost: number | string | null;
  totalCost?: number | string | null;
  /** The supplier's own SKU / pieces-per-supplier-unit — null on lines that never carried them. */
  sku?: string | null;
  packSize?: number | null;
  /** The line's own unit name ("tray"): a line that states one is labelled and keeps its product. */
  unitLabel?: string | null;
  /** W-1484: the buyer's internal note (never printed for the supplier); null on lines that have none. */
  note?: string | null;
}

export interface PurchaseOrder {
  id: string;
  poNumber: string;
  supplier: Supplier;
  status: POStatus;
  items: POItem[];
  /**
   * The server-stored document total: the raw Prisma `PurchaseOrder.totalAmount` (`Decimal(10,2)`), so a
   * numeric STRING. B719 (#1485): this type used to declare a `total` the API never sends, so the list's
   * Total column read `undefined` and showed $0.00 on every row. Read it through `poDisplayTotal` (@routeflow/pricing).
   */
  totalAmount?: number | string | null;
  /** False: every amount on this order is null (the shared cost rule). Absent = visible. */
  costVisible?: boolean;
  expectedDate: string;
  notes?: string;
  createdAt: string;
  /** W-1477 S2b: stamped by send, close and cancel; null on POs from before (ISO). */
  sentAt?: string | null;
  closedAt?: string | null;
  cancelledAt?: string | null;
  /** Detail read only (`GET /inventory/purchase-orders/:id`): the receipts history and the linked bill. */
  receipts?: PurchaseOrderReceipt[];
  vendorBill?: PurchaseOrderBillLink | null;
  /** W-3633: every linked bill, oldest first; absent from an older server. */
  vendorBills?: PurchaseOrderBillLink[];
  /** Detail read only: the live expected (ESTIMATE) charges (W-1482 E0). */
  charges?: ChargeRow[];
}

/** The oldest live (not void) supplier bill of a purchase order. */
export function liveBillOf<B extends { status?: string }>(po: {
  vendorBills?: B[];
  vendorBill?: B | null;
}): B | null {
  return (po.vendorBills ?? [po.vendorBill]).find((b) => !!b && b.status !== "VOID") ?? null;
}

export interface POLineItem {
  productId: string;
  qty: string;
  unitCost: string;
  /** Whole boxes/cases — only used when the selected product's `unitsPerBox > 1`. */
  boxes: string;
  /** Loose pieces beyond whole boxes — only used when boxed. */
  pieces: string;
  /** W-1756: an edited line's stored row (with its product), so the preview is what the server saves. */
  stored?: (StoredPOLineRow & { productId: string }) | null;
  /** W-2080: a stable id for a row of the Create form, so per-row state survives a removed row above it. */
  uid?: string;
}

let lineUid = 0;
export const emptyPOLine = (): POLineItem => ({
  uid: `po-line-${++lineUid}`,
  productId: "",
  qty: "",
  unitCost: "",
  boxes: "",
  pieces: "",
});

/**
 * A PO line's money, from the ENTERED figures, through the one `@routeflow/pricing` builder (`buildPOLine`;
 * no money math lives here). A boxed line (`unitsPerBox > 1`) is entered as Boxes+Pieces at a Cost-per-Box:
 * its total is roundMoney(costPerBox x pieces / unitsPerBox), exact, NOT pieces x a rounded per-piece cost
 * (1,000 boxes of 12 at $11.00 is $11,000.00; the per-piece route gave $11,000.40). The per-piece `unitCost`
 * (4 dp) is for costing only. A non-boxed line is per piece: roundMoney(qty x unitCost). Never throws: an
 * unusable entry is an all-zero line (the forms validate it separately).
 */
export interface POLineResolved extends POLineAmounts {
  /** Whole cases and loose pieces of a boxed line (null for a per-piece line): the wire quantity. */
  cases: number | null;
  loosePieces: number | null;
}

export function resolvePOLineAmounts(line: POLineItem, unitsPerBox: number): POLineResolved {
  try {
    if (unitsPerBox > 1) {
      const boxes = Math.max(0, Math.trunc(Number(line.boxes) || 0));
      const pieces = Math.max(0, Math.trunc(Number(line.pieces) || 0));
      const split = normalizeBoxesPieces({ boxes, pieces, unitsPerBox });
      const cases = split.boxes ?? 0;
      const loosePieces = split.pieces ?? 0;
      // W-1756 (R-2388): the server's own kept-line rule; the stored row only while the product is the stored one
      const stored = line.stored && line.stored.productId === line.productId ? line.stored : null;
      return {
        ...buildEditedPOLine(
          { packSize: unitsPerBox, caseCost: Number(line.unitCost) || 0, cases, loosePieces },
          stored,
        ),
        cases,
        loosePieces,
      };
    }
    return {
      ...buildPOLine({ qtyOrdered: Number(line.qty) || 0, unitCost: Number(line.unitCost) || 0 }),
      cases: null,
      loosePieces: null,
    };
  } catch {
    return {
      qtyOrdered: 0,
      unitCost: 0,
      totalCost: 0,
      packSize: null,
      caseCost: null,
      cases: null,
      loosePieces: null,
    };
  }
}

/**
 * The money of a STORED line (a `POItem` as `GET /inventory/purchase-orders/:id` returns it) for display.
 * A boxed line's stored `unitCost` is the per-piece figure at 4 dp, for costing only: `qtyOrdered x unitCost`
 * is the exact drift #1199 fixed (1,000 cases of $11.00 stored at $11,000.00 read back as $11,000.40). The
 * document figure is the stored exact `totalCost`, so it wins whenever the row carries one; a row without
 * it (or an unusable one) is rebuilt through the one `@routeflow/pricing` builder from the case cost
 * `derivedCaseCost` reads back, which shows an OLD drifted row honestly rather than masking it.
 */
// B699/B722: `linePack` moved to `@routeflow/pricing` (mobile's PO detail screen
// needed the identical stored-wins rule and had none — #2066 review round);
// re-exported under this file's original name so every existing
// `from "./purchase-orders-shared"` import of it keeps working unchanged.
export { linePack };

export function resolveStoredPOLineAmounts(
  item: Pick<POItem, "qtyOrdered" | "unitCost" | "totalCost" | "packSize">,
  livePack: number,
): POLineResolved {
  const unitsPerBox = linePack(item, livePack);
  const qtyOrdered = Math.max(0, Number(item.qtyOrdered) || 0);
  const unitCost = Math.max(0, Number(item.unitCost) || 0);
  const stored = item.totalCost != null ? Number(item.totalCost) : NaN;
  const exact = Number.isFinite(stored) && stored >= 0 ? roundMoney(stored) : null;
  const withExact = (a: POLineResolved): POLineResolved =>
    exact == null ? a : { ...a, totalCost: exact };
  try {
    if (unitsPerBox > 1) {
      const split = normalizeBoxesPieces({ qty: Math.trunc(qtyOrdered), unitsPerBox });
      const cases = split.boxes ?? 0;
      const loosePieces = split.pieces ?? 0;
      const caseCost = derivedCaseCost(unitCost, unitsPerBox, { totalCost: exact, qtyOrdered });
      return withExact({
        ...buildPOLine({ packSize: unitsPerBox, caseCost, cases, loosePieces }),
        cases,
        loosePieces,
      });
    }
    return withExact({
      ...buildPOLine({ qtyOrdered, unitCost }),
      cases: null,
      loosePieces: null,
    });
  } catch {
    return {
      qtyOrdered,
      unitCost,
      totalCost: exact ?? 0,
      packSize: null,
      caseCost: null,
      cases: null,
      loosePieces: null,
    };
  }
}

/**
 * Resolve one line to a piece-total `qty` and a per-piece `unitCost` (validation and display of the piece
 * quantity; `qtyOrdered` lands in PIECES to match `qtyReceived` after a receive). The MONEY of a line is `resolvePOLineAmounts(...).totalCost`, never `qty * unitCost`.
 * Non-boxed lines pass through as typed.
 */
export function resolvePOLine(
  line: POLineItem,
  unitsPerBox: number,
): { qty: number; unitCost: number } {
  if (unitsPerBox > 1) {
    const a = resolvePOLineAmounts(line, unitsPerBox);
    return { qty: a.qtyOrdered, unitCost: a.unitCost };
  }
  return { qty: Number(line.qty) || 0, unitCost: Number(line.unitCost) || 0 };
}

/**
 * The line as `POST /inventory/purchase-orders` takes it: a boxed line goes as the ENTERED case figures (the
 * server computes the exact total and ignores any client figure), a per-piece line as pieces and a per-piece
 * cost.
 */
export function toCreateItem(line: POLineItem, unitsPerBox: number) {
  if (unitsPerBox > 1) {
    const a = resolvePOLineAmounts(line, unitsPerBox);
    return {
      productId: line.productId,
      packSize: unitsPerBox,
      caseCost: a.caseCost ?? 0,
      cases: a.cases ?? 0,
      loosePieces: a.loosePieces ?? 0,
    };
  }
  const { qty, unitCost } = resolvePOLine(line, unitsPerBox);
  return { productId: line.productId, qty, unitCost };
}

/** The stock reader's figure (pieces) or null when the product carries none, never a made-up 0. */
export const onHandOf = (v: number | string | null | undefined): number | null =>
  v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v);

/**
 * The on-hand text of a PO line. On hand is stock TODAY, so a boxed split uses the product's CURRENT pack
 * (`livePack`, the catalog's units-per-box), never the line's stored `linePack`: after a repack 12 -> 6,
 * 30 pcs reads "5 boxes", the same as the inventory screen. A fractional figure keeps its fraction
 * and is not split ("30.5 pcs"); a missing figure is a dash.
 */
export function onHandLabel(raw: number | string | null | undefined, livePack: number): string {
  const n = onHandOf(raw);
  if (n == null) return "—";
  if (!Number.isInteger(n)) return `${n.toLocaleString("en-US", { maximumFractionDigits: 3 })} pcs`;
  return unitsLabel(n, livePack > 1 ? livePack : null);
}

/** A stored line's display name, composed from its OWN include ("<Family> - <Variant>"), so an archived or
 *  deleted product keeps its family name and nothing flips while the catalog loads. */
export function poLineName(item: Pick<POItem, "product">, catalogName?: string): string {
  const p = item.product;
  if (!p) return catalogName ?? "—";
  // An include that carries no family fields at all (an older read shape) cannot compose the name;
  // the catalog's composed name is then the only source. A real read always has them (null for a standalone).
  if (p.parentProductId === undefined && catalogName) return catalogName;
  return displayProductName(p);
}

/**
 * B1526: the ONE "a line with a quantity must have a cost" rule of Create and Edit purchase order.
 * Returns the 0-based indexes of lines that name a product and a quantity but carry no cost.
 * `packFor` is the line's pack (a boxed line counts boxes or pieces, a plain line its quantity).
 */
export function costlessLineIndexes<L extends POLineItem>(
  lines: readonly L[],
  packFor: (line: L) => number,
): number[] {
  return lines.flatMap((l, i) => {
    const hasQty = packFor(l) > 1 ? Number(l.boxes) > 0 || Number(l.pieces) > 0 : !!l.qty;
    return l.productId && hasQty && !l.unitCost ? [i] : [];
  });
}

/** The words Create and Edit both show for the first costless line (0-based index). */
export const costlessLineMessage = (index: number) => `Add a cost for line ${index + 1}.`;

/**
 * Still to come on a PO line, never negative. Rounded to the column's 3dp: quantities are Decimal(10,3) and the raw
 * float subtraction yields artifacts (1.2 - 0.4 = 0.7999999999999999). Shared by the receive page and the receive modal.
 */
export const outstandingQty = (item: {
  qtyOrdered?: number | string;
  qtyReceived?: number | string;
}) =>
  Math.max(
    0,
    Math.round((Number(item.qtyOrdered ?? 0) - Number(item.qtyReceived ?? 0)) * 1000) / 1000,
  );

/** A piece quantity as the clerk reads it: "2 boxes + 3 pieces" on a boxed line, the bare number otherwise. */
export function sayQty(n: number, unitsPerBox: number): string {
  if (!(unitsPerBox > 1)) return String(n);
  const s = normalizeBoxesPieces({ qty: n, unitsPerBox });
  return formatQtySplit({ qty: s.qty, boxes: s.boxes, pieces: s.pieces });
}

/** B1479: "48 boxes is more than the 3 boxes ordered." for a receipt above what is outstanding, else null. */
export function overReceiptMessage(
  qty: number,
  item: { qtyOrdered?: number | string; qtyReceived?: number | string },
  unitsPerBox: number,
): string | null {
  const outstanding = outstandingQty(item);
  if (!(qty > outstanding)) return null;
  const tail = outstanding === Number(item.qtyOrdered ?? 0) ? "ordered" : "still to come";
  return `${sayQty(qty, unitsPerBox)} is more than the ${sayQty(outstanding, unitsPerBox)} ${tail}.`;
}
