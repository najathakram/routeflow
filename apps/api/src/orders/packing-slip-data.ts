/**
 * Packing-slip page data (#3168). Pure: one page per carrier order, from what is physically packed —
 * the non-cancelled lines with their quantity in the line's own display unit — and NO money anywhere
 * (a packing slip travels in the parcel; prices stay on the invoice). The PDF template only lays this
 * out, so the decisions are unit-testable (the template is mocked under Jest, like the invoice one).
 */
import { invoiceLineQtyText, type FamilyRow, type ProductLine } from "@routeflow/pricing";
import { FulfillPath, OrderStatus } from "@prisma/client";
import { addressLines, addressText } from "@routeflow/types";
import { carrierLabel } from "../common/shipping";
import type { BatchShipOutcome } from "./order-batch-ship";
import { LIVE_BACKORDER_ORDER_STATUSES } from "./backorder-marker";
import { roundQty } from "../common/invoiced-sales";
import { notesWithoutStatusLines } from "./order-status-lines";
import {
  LINE_NAME_PRODUCT_SELECT,
  displayLineDescription,
  lineDisplayName,
  type LooseLineProduct,
} from "../invoices/invoice-line-name";
import { storedAddress } from "../invoices/invoice-bill-to";
import { invoiceLinesInOrder } from "../invoices/invoice-line-position";
import { paperProductTotals, type PaperLine } from "../invoices/paper-product-totals";
import type { InvoiceLineOrderFacts } from "../invoices/invoice-line-order";

export interface PackingSlipSeller {
  businessName?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  phone?: string | null;
  logoDataUri?: string;
}

export interface PackingSlipOrderLike {
  id: string;
  orderNumber: string | null;
  status: OrderStatus;
  fulfillPath: FulfillPath;
  shippingCarrier: string | null;
  shippingTrackingNumber: string | null;
  notes?: string | null;
  /** W-3703: the ship-to stored on each live invoice of the order. */
  invoices?: { shipTo: unknown }[];
  customer: {
    businessName: string;
    contactName: string;
    addresses: {
      line1: string;
      line2?: string | null;
      city: string;
      state: string;
      zip: string;
      isDefault?: boolean;
      addressType?: string | null;
    }[];
  };
  items: {
    name: string | null;
    qty: unknown;
    boxes: number | null;
    pieces: number | null;
    unitLabel: string | null;
    status: string;
    /** SA-714 R1: pieces sold past stock; > 0 prints the "Backorder" tag. Display only. */
    backorderedPieces?: unknown;
    product?: (LooseLineProduct & { sku?: string | null; unitSku?: string | null }) | null;
  }[];
}

export interface PackingSlipLine {
  name: string;
  sku: string | null;
  /** The line's count; a part of the ordered count reads "4 of 10" (W-3737). */
  qtyText: string;
  backordered: boolean;
  isPart?: true;
}

/** The OrderItem columns a slip line reads (one const so a DB spec can run the exact select). */
export const PACKING_SLIP_LINE_SELECT = {
  name: true,
  qty: true,
  boxes: true,
  pieces: true,
  unitLabel: true,
  status: true,
  backorderedPieces: true, // SA-714 R1: the "Backorder" tag (display only)
  productId: true, // W-2719: these and the product's id, unit and pack size are what "Total by product" counts with
  unitsPerBox: true,
  packLabel: true,
  baseLabel: true,
  product: {
    select: {
      ...LINE_NAME_PRODUCT_SELECT, // W-2167: the family facts a variant line reads
      id: true,
      unit: true,
      unitsPerBox: true,
      sku: true,
      unitSku: true,
    },
  },
} as const;

/**
 * IF-6a: an invoice a slip is printed from. Its OWN lines are packed (an order of 10 billed as 6 + 4
 * prints 6, then 4); a credit note is never read. No price, tax or total is selected.
 */
export interface PackingSlipInvoiceLike {
  id: string;
  invoiceNumber: string | null;
  status: string;
  shippingCarrier: string | null;
  shippingTrackingNumber: string | null;
  /** W-3703: the ship-to stored on this invoice, before the customer's. */
  shipTo?: unknown;
  customer: PackingSlipOrderLike["customer"];
  /** The linked order's path decides SHIP-only; an order-less invoice has no path and always prints. */
  order: { fulfillPath: FulfillPath; status?: OrderStatus; notes?: string | null } | null;
  items: {
    /** R-893: the order facts `invoiceLinesInOrder` reads, so the slip lists lines as the PDF does. */
    id: string;
    position?: number | null;
    createdAt?: Date | string | null;
    productId?: string | null;
    unitsPerBox?: unknown;
    description: string | null;
    qty: unknown;
    boxes: number | null;
    pieces: number | null;
    unitLabel: string | null;
    /** A system-written line (a bounce fee, an imported summary) is not a thing to pack. */
    systemKind: string | null;
    product?: (LooseLineProduct & { sku?: string | null; unitSku?: string | null }) | null;
    /** The order line it bills; null for a line typed on the invoice, or when that order line is gone. */
    orderItem?: (SlipCount & { id: string; productId: string | null; status: string }) | null;
  }[];
}

/** The InvoiceItem columns a slip line reads. Quantities only: no money column is ever selected. */
export const PACKING_SLIP_INVOICE_LINE_SELECT = {
  id: true,
  position: true,
  createdAt: true,
  productId: true,
  unitsPerBox: true,
  description: true,
  qty: true,
  boxes: true,
  pieces: true,
  unitLabel: true,
  systemKind: true,
  packLabel: true, // W-2719
  baseLabel: true,
  product: {
    select: {
      ...LINE_NAME_PRODUCT_SELECT, // W-2167: the family facts a variant line reads
      id: true,
      unit: true,
      unitsPerBox: true,
      sku: true,
      unitSku: true,
    },
  },
} as const;

/** W-3737: the order line an invoice line bills. Apart from the select above, which the invoice list reads too. */
export const PACKING_SLIP_ORDERED_SELECT = {
  id: true,
  productId: true,
  qty: true,
  boxes: true,
  pieces: true,
  unitLabel: true,
  status: true,
} as const;

export type PackingSlipDocument =
  | { kind: "order"; order: PackingSlipOrderLike }
  | { kind: "invoice"; invoice: PackingSlipInvoiceLike };

export interface PackingSlipPage {
  /** The order or invoice id this page was printed from. */
  documentId: string;
  /** "For invoice INV-x" / "For order ORD-y". */
  heading: string;
  orderId: string;
  orderNumber: string;
  seller: PackingSlipSeller;
  shipTo: string[];
  carrier: string | null;
  trackingNumber: string | null;
  /** What the counts are: "To pack", or "Packed of ordered" when a line shows both. */
  qtyTitle: string;
  lines: PackingSlipLine[];
  /** W-3737: the order's notes as typed; absent unless the business prints them. */
  notes?: string;
  /** W-2719: "Total by product"; absent unless the business picked the packing slip. */
  productTotals?: FamilyRow[];
}

/** Tenant key `orders.packingSlipAllPaths`: on, a slip prints for any fulfilment path, not only SHIP. */
export interface SlipPathOpts {
  allPaths?: boolean;
}

/** Why an order gets no slip, or null. Only carrier orders have slips (unless the tenant key is on); a cancelled order has nothing to pack. */
export function classifyForSlip(
  o: { status: OrderStatus; fulfillPath: FulfillPath },
  opts: SlipPathOpts = {},
): BatchShipOutcome | null {
  if (o.fulfillPath !== FulfillPath.SHIP && opts.allPaths !== true) return "NOT_CARRIER_ORDER";
  if (o.status === OrderStatus.CANCELLED) return "NOT_CONFIRMED";
  return null;
}

/** Why an invoice gets no slip, or null. A void invoice packs nothing; the linked order's path follows the order rule. */
export function classifyInvoiceForSlip(
  inv: Pick<PackingSlipInvoiceLike, "status" | "order">,
  opts: SlipPathOpts = {},
): BatchShipOutcome | null {
  if (inv.status === "VOID") return "NOT_CONFIRMED";
  if (inv.order && inv.order.fulfillPath !== FulfillPath.SHIP && opts.allPaths !== true)
    return "NOT_CARRIER_ORDER";
  return null;
}

const num = (v: unknown): number =>
  typeof v === "number"
    ? v
    : typeof v === "string"
      ? parseFloat(v)
      : ((v as { toNumber?: () => number })?.toNumber?.() ?? 0);

type SlipCount = Pick<
  PackingSlipInvoiceLike["items"][number],
  "qty" | "boxes" | "pieces" | "unitLabel"
>;
const qtyTextOf = (l: SlipCount) => invoiceLineQtyText({ ...l, qty: num(l.qty) });
/** A line with a split or a named unit stores its qty in pieces; a bare one counts in the unit it was sold by. */
const isInPieces = (l: SlipCount) => l.boxes != null || l.pieces != null || !!l.unitLabel?.trim();

/**
 * W-3737: the order line this invoice is only a part of, or null (all of it, more, or not comparable). The invoice's
 * lines count together: those of this order line, and those of its product that name none (the back-sync adds them up too).
 */
function partOf({ order, items }: PackingSlipInvoiceLike, line: (typeof items)[number]) {
  const o = line.orderItem;
  if (!o || o.status === "CANCELLED" || order?.status === OrderStatus.CANCELLED) return null;
  if (o.productId !== line.productId) return null;
  const together = items.filter(
    (i) =>
      i === line ||
      (!i.systemKind &&
        i.productId === o.productId &&
        (i.orderItem ? i.orderItem.id === o.id : !!i.productId)),
  );
  if (together.some((i) => isInPieces(i) !== isInPieces(o))) return null;
  const billed = together.reduce((sum, i) => sum + num(i.qty), 0);
  return roundQty(billed) < num(o.qty) ? o : null;
}

/** R-893 (SA-1058): the invoice's ONE shown order, the PDF's (A-Z for a legacy invoice), never the read order. */
function shownItems(invoice: PackingSlipInvoiceLike) {
  type Line = PackingSlipInvoiceLike["items"][number] & InvoiceLineOrderFacts;
  return invoiceLinesInOrder(invoice.items as Line[]);
}

/**
 * IF-6a: the ONE seam for what a slip packs. An order packs its non-cancelled lines; an invoice packs its
 * own InvoiceItem rows (never the order's, never a credit note's), less system lines. Boxed lines print in
 * their own unit through `invoiceLineQtyText` ("3 Cases", not "72"). W-3737: an invoice line that is a part of its
 * order line also says how many were ordered.
 */
export function packLinesFor(
  doc: PackingSlipDocument,
  opts: { showBackorder?: boolean } = {},
): PackingSlipLine[] {
  if (doc.kind === "invoice") {
    return shownItems(doc.invoice)
      .filter((i) => !i.systemKind)
      .map((i) => {
        const ordered = partOf(doc.invoice, i);
        return {
          name:
            displayLineDescription(i.description?.trim(), i.product) || i.product?.name || "Item",
          sku: i.product?.unitSku ?? i.product?.sku ?? null,
          qtyText: ordered ? `${qtyTextOf(i)} of ${qtyTextOf(ordered)}` : qtyTextOf(i),
          backordered: false,
          ...(ordered && { isPart: true as const }),
        };
      });
  }
  const o = doc.order;
  return o.items
    .filter((i) => i.status !== "CANCELLED")
    .map((i) => ({
      name: lineDisplayName(i) ?? "Item",
      sku: i.product?.unitSku ?? i.product?.sku ?? null,
      qtyText: qtyTextOf(i),
      backordered:
        opts.showBackorder === true &&
        LIVE_BACKORDER_ORDER_STATUSES.has(o.status) &&
        i.status !== "CANCELLED" &&
        num(i.backorderedPieces) > 0,
    }));
}

function shipToLines({
  customer,
  ...src
}: Pick<PackingSlipInvoiceLike & PackingSlipOrderLike, "shipTo" | "customer" | "invoices">) {
  // Ship-to: the one stored on the invoice, for an order the one all its live invoices share (W-3703), else the customer's SHIPPING/DELIVERY address first (a billing
  // default must not win), then the default, then the first one.
  const isShipping = (a: { addressType?: string | null }) =>
    ["SHIPPING", "DELIVERY"].includes((a.addressType ?? "").trim().toUpperCase());
  const [own] = [...customer.addresses].sort(
    (a, b) =>
      Number(isShipping(b)) - Number(isShipping(a)) ||
      Number(!!b.isDefault) - Number(!!a.isDefault),
  );
  const [first, ...rest] = (src.invoices ?? [src]).map((i) => storedAddress(i.shipTo));
  const shared = rest.every((a) => addressText(a) === addressText(first)) && first;
  const where = addressLines(shared || own);
  return [customer.businessName, customer.contactName, ...where].filter(
    (s): s is string => !!s && s.trim() !== "",
  );
}

/** One page per document, in the order given. */
export function buildSlipPages(
  docs: PackingSlipDocument[],
  seller: PackingSlipSeller,
  opts: {
    showBackorder?: boolean;
    notes?: boolean;
    productTotals?: boolean;
    productLines?: ReadonlyArray<ProductLine>;
  } = {},
): PackingSlipPage[] {
  return docs.map((doc) => {
    // The lines that print: cancelled order lines and system invoice lines are not goods.
    const rows = !opts.productTotals
      ? []
      : paperProductTotals(
          (doc.kind === "order"
            ? doc.order.items.filter((i) => i.status !== "CANCELLED")
            : shownItems(doc.invoice)) as PaperLine[],
          opts.productLines,
        );
    const src = doc.kind === "order" ? doc.order : doc.invoice;
    const lines = packLinesFor(doc, opts);
    const typed = opts.notes
      ? notesWithoutStatusLines(doc.kind === "order" ? doc.order.notes : doc.invoice.order?.notes)
      : null;
    const notes = typeof typed === "string" ? typed.trim() : "";
    const number = (doc.kind === "order" ? doc.order.orderNumber : doc.invoice.invoiceNumber) ?? "";
    return {
      documentId: src.id,
      heading: `For ${doc.kind} ${number}`.trim(),
      orderId: src.id,
      orderNumber: number,
      seller,
      shipTo: shipToLines(src),
      carrier: src.shippingCarrier
        ? carrierLabel(src.shippingCarrier) || src.shippingCarrier
        : null,
      trackingNumber: src.shippingTrackingNumber?.trim() || null,
      qtyTitle: lines.some((l) => l.isPart) ? "Packed of ordered" : "To pack",
      lines,
      ...(notes ? { notes } : {}),
      ...(rows.length ? { productTotals: rows } : {}),
    };
  });
}

export function buildPackingSlipPages(
  orders: PackingSlipOrderLike[],
  seller: PackingSlipSeller,
  /**
   * SA-716 M1: the slip goes to the customer, so the "Backorder" tag is OFF until PR2's visibility policy
   * (`orders.buyerBackorderVisibility`) is on master and the caller passes it. Even then it follows the
   * live-order rule (never on a DELIVERED, DRAFT or CANCELLED order or a cancelled line).
   */
  opts: { showBackorder?: boolean } = {},
): PackingSlipPage[] {
  return buildSlipPages(
    orders.map((order) => ({ kind: "order" as const, order })),
    seller,
    opts,
  );
}
