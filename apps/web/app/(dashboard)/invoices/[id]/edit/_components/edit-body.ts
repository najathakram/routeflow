import { type HeldSplitLine, isNsfLine, normalizeBoxesPieces } from "@routeflow/pricing";
import type { PriceType } from "@routeflow/types";
import type { Invoice, UpdateInvoiceItem } from "@/lib/api/invoices";
import type { StartedFrom } from "./EditLineAids";
import type { InvoiceUnitFields } from "../../../new/invoice-line-unit-adapter";

/**
 * The edit form's line, and the body a save of the form sends. One builder, so the save and W-2604's Undo (the same
 * body built from the invoice as the form opened on it) cannot drift apart.
 */

/** W-3149: what the unit picker reads and writes. Set on lines ADDED in this edit only; never sent but `unitLabel`. */
type NewLineUnitFields = Partial<
  Pick<
    InvoiceUnitFields,
    | "unit"
    | "boxes"
    | "pieces"
    | "sellBy"
    | "listPrice"
    | "tierPrices"
    | "packBase"
    | "packDisplay"
    | "unitFactor"
    | "pieceUnit"
    | "pieceUnitPrice"
    | "startOnDefaultUnit"
    | "priceEdited"
  >
>;

export interface LineItemState extends NewLineUnitFields {
  key: string;
  /** Stored row id (SA-186). Sent back so the server matches THIS row, never by
   *  position or product. Absent on lines added in this session. */
  id?: string;
  /** W-2583: the sale's line behind this row, which survives a save that rewrites the invoice's rows. */
  orderItemId?: string | null;
  /** W-2583: set on a sent sale's unit line; `qty` then counts this unit, never pieces. */
  unitLabel?: string;
  /** W-2801: that line as stored: its loose pieces count while the count stays (`storedUnitSplit`). Never sent. */
  storedLine?: HeldSplitLine &
    Partial<Record<"unitPrice" | "subtotal" | "discount" | "lineDiscount", unknown>>;
  /** SA-184/189: a stored box line whose pack cannot be recovered (no snapshot,
   *  split not derivable). Shown read-only until the operator sets the pack. */
  locked?: boolean;
  /** The stored figures of a locked line, re-sent verbatim so it stays untouched. */
  storedBoxes?: number;
  storedPieces?: number;
  /** Operator-attested pack (integer >= 2) set by unlocking; sent as `unitsPerBox`. */
  attestedPack?: number;
  productId?: string;
  /** W-3746: the picked product's regulated category, for the tax in the total. Never sent. */
  trackedCategoryId?: string | null;
  /** W-2653: added by "Add a charge" on a sent sale: a typed fee line with no product. */
  charge?: boolean;
  description: string;
  /** #2656: carried so the NSF fee line's tax rate can be locked at 0 (the server refuses > 0). */
  systemKind?: string | null;
  qty: number;
  unitPrice: number;
  taxRate: number;
  discount: number;
  keepsDiscount?: boolean; // W-3647: that discount is its order line's, in full
  fullDiscount?: number; // its order line's discount as the box first shows it
  savedBelow?: number; // the discount of a row saved below 0.00, as an older invoice can hold
  /** Set when the product has box packaging (unitsPerBox > 1). `qty` stays in
   *  total pieces; boxes/pieces are derived from it so boxed lines prorate. */
  unitsPerBox?: number;
  /** The row's own pack, also when it is stored without a split: `qty` then counts boxes (B683). Never sent. */
  storedPack?: number;
  /** Per-line note (buyer-visible) — MUST round-trip: the update endpoint
   *  delete-and-recreates items, so dropping this wipes order-carried notes. */
  notes?: string;
  /** BUY_N_GET_M snapshot carried from the order line: whole free selling units.
   *  MUST round-trip for the same reason as `notes` — but this one is MONEY: drop
   *  it and an agreed 12-boxes-2-free line re-prices from $350 to $420 on save. */
  promoFreeUnits?: number;
  /** Whole selling units the snapshot above was earned at, so a qty edit rescales
   *  it instead of handing over free units the new quantity never earned. */
  promoBaseUnits?: number;
  /** The product the free units were earned on: another one bills none of them. */
  promoProductId?: string | null;
  /** How the stored price is named (standard, special, promo...). */
  priceType?: PriceType;
  /** H3b: the price this line was offered at (the stored price on load, the tier price on a pick). A
   *  Reason field shows once the price moves off it; the server judges the move against the customer's
   *  tier price (a special price needs the reason). */
  offeredPrice?: number;
  overrideReason?: string;
  /** W-2854: the reason already saved on this line. */
  storedReason?: string;
  /** W-1870: set while the price is the customer's last price from a fresh pick; any price change clears it. */
  startedFrom?: StartedFrom;
}

/** H3b: this product line's price has moved off the price it was offered at (half a cent, pricing's own band). */
export const priceMoved = (it: LineItemState): boolean =>
  !!it.productId &&
  it.offeredPrice != null &&
  Math.abs(Number(it.unitPrice) - it.offeredPrice) >= 0.005;

/** W-2854: a moved price drops the saved price's text; moving back brings it back. */
export function carryReason(was: LineItemState, next: LineItemState): LineItemState {
  const moved = priceMoved(next);
  if (moved === priceMoved(was)) return next;
  if (moved)
    return next.overrideReason === next.storedReason
      ? { ...next, overrideReason: undefined }
      : next;
  return next.overrideReason === undefined ? { ...next, overrideReason: next.storedReason } : next;
}

/** W-2854: where the reason link shows: a staff price, or a saved reason. */
export const offersReason = (it: LineItemState): boolean =>
  !!it.productId &&
  (priceMoved(it) ||
    !!it.storedReason ||
    (!!it.id && (it.priceType === "DISCOUNTED" || it.priceType === "MANUAL")));

/** W-2854: a new price sends the typed reason; a held price sends it only when it changed ("" empties). */
function reasonPayload(it: LineItemState) {
  const typed = (it.overrideReason ?? "").trim();
  // A price typed back hides the link: what was typed beside the dropped price is not sent.
  const send = priceMoved(it)
    ? !!typed
    : offersReason(it) && typed !== (it.storedReason ?? "").trim();
  return send ? { overrideReason: typed } : {};
}

/**
 * Boxed split for a line, derived from its `qty` (total pieces) + `unitsPerBox`.
 * Returns nulls for non-boxed lines so callers pass through to `unitPrice * qty`.
 * Mirrors the invoice CREATE page + the server, which prorate a boxed line as
 * `unitPrice * (boxes + pieces / unitsPerBox)` (unitPrice is the BOX price).
 */
export function lineSplit(it: { qty: number; unitsPerBox?: number }): {
  boxes: number | null;
  pieces: number | null;
} {
  const upb = Number(it.unitsPerBox ?? 0);
  if (upb > 1) {
    const s = normalizeBoxesPieces({ qty: it.qty, unitsPerBox: upb });
    return { boxes: s.boxes, pieces: s.pieces };
  }
  return { boxes: null, pieces: null };
}

/**
 * BUY_N_GET_M free units for this line, rescaled when the operator edits the qty.
 * The snapshot was earned at `promoBaseUnits` whole selling units, so a shrunk line
 * earns proportionally fewer and a grown one never earns MORE than was agreed
 * (mirrors the order engine's `rescaleBogoFreeUnits` fallback). Capped at
 * units − 1: the buyer always pays the N in every (N + M), so no line is all free.
 */
export function lineFreeUnits(it: LineItemState): number {
  // A line being retyped has no product yet: its free units stay (the server keeps them too).
  if (it.promoFreeUnits && it.productId && it.productId !== it.promoProductId) return 0;
  const stored = Math.max(0, Math.trunc(it.promoFreeUnits ?? 0));
  if (stored <= 0) return 0;
  const { boxes } = lineSplit(it);
  const units = Math.trunc(Number(boxes != null ? boxes : it.qty) || 0);
  if (units <= 0) return 0;
  const base = Math.max(0, Math.trunc(it.promoBaseUnits ?? units));
  const earned = base > 0 ? Math.floor((stored * units) / base) : stored;
  return Math.min(stored, earned, units - 1);
}

export function createEmptyItem(): LineItemState {
  return {
    key: Math.random().toString(36).slice(2),
    description: "",
    qty: 1,
    unitPrice: 0,
    taxRate: 0,
    discount: 0,
  };
}

/** The form's one blank row, as it was put there. */
export const isUntouched = ([it, ...more]: readonly LineItemState[]): boolean =>
  !more.length &&
  JSON.stringify({ ...it, key: "" }) === JSON.stringify({ ...createEmptyItem(), key: "" });

/** The invoice's own details as the form holds them. */
export type EditHeader = Record<
  | "issueDate"
  | "dueDate"
  | "discount"
  | "shippingFee"
  | "notes"
  | "terms"
  | "paymentTermsLabel"
  | "referenceNumber"
  | "subject",
  string
>;

export function editBody({
  id,
  expectedUpdatedAt,
  header,
  lines,
  current,
  saleEdit,
  orderLines,
}: {
  id: string;
  expectedUpdatedAt: string | undefined;
  header: EditHeader;
  lines: readonly LineItemState[];
  /** The stored invoice this body is a change to. */
  current: Pick<Invoice, "items" | "dueDate"> | undefined;
  saleEdit: boolean;
  orderLines: boolean;
}) {
  const { issueDate, dueDate, notes, terms, referenceNumber, subject, paymentTermsLabel } = header;
  // W-2583: on a sent sale an emptied date is a change (null clears it, and its term); elsewhere it is left out.
  const dueCleared = saleEdit && !dueDate && !!current?.dueDate;
  return {
    id,
    expectedUpdatedAt,
    issueDate: issueDate || undefined,
    dueDate: dueCleared ? null : dueDate || undefined,
    discount: parseFloat(header.discount) || 0,
    shippingFee: parseFloat(header.shippingFee) || 0,
    notes: notes.trim(), // B1579: "" clears (W-663), as mobile edit already does
    terms: terms.trim(),
    // Sent even when empty: "" is how this form CLEARS a stale label /
    // reference / subject (the server maps it to null). Collapsing them to
    // undefined would leave the old "Net 30" on an invoice whose due date the
    // operator just hand-typed, and make a blanked PO number reappear.
    paymentTermsLabel: dueCleared ? undefined : paymentTermsLabel,
    referenceNumber: referenceNumber.trim(),
    subject: subject.trim(),
    items: lines.map((it): UpdateInvoiceItem => {
      // Send the boxed split so the server prorates (unitPrice is the BOX price).
      // Without boxes/pieces the server falls back to unitPrice*qty and over-charges.
      const { boxes, pieces } = lineSplit(it);
      // W-2583: a unit line sends its stored unit name and the count; the server takes no split or free units with it.
      // On a sent sale the order engine works the free units out; a rescaled figure is refused.
      const freeUnits = orderLines || it.unitLabel ? 0 : lineFreeUnits(it);
      const was = it.productId && !it.unitLabel && current?.items?.find((x) => x.id === it.id);
      const typed = it.priceEdited && was && !was.unitLabel;
      return {
        ...(it.id ? { id: it.id } : {}),
        productId: it.productId,
        description: it.description,
        qty: Number(it.qty),
        ...(it.unitLabel
          ? { unitLabel: it.unitLabel }
          : // W-3151: a unit line now on the plain pack says so with a blank unit
            current?.items?.some((x) => x.id === it.id && x.unitLabel?.trim())
            ? { unitLabel: "" }
            : {}),
        unitPrice: Number(it.unitPrice),
        // W-3965: the same price typed again. The server can't see it, so the page says it.
        ...(typed && Number(was.unitPrice) === Number(it.unitPrice) ? { priceTyped: true } : {}),
        // #2656: a fee line goes as 0; on a sent sale it goes back at its stored rate (a fee row must be unchanged).
        taxRate: isNsfLine(it)
          ? orderLines
            ? Number(current?.items?.find((x) => x.id === it.id)?.taxRate ?? 0)
            : 0
          : it.taxRate != null
            ? Number(it.taxRate)
            : undefined,
        // W-3164: an order line's goes as shown, 0 too, unless the answer carried none or one below 0
        discount: (
          it.keepsDiscount
            ? Number(it.discount) >= 0 &&
              current?.items?.find((x) => x.id === it.id)?.discount != null
            : Number(it.discount ?? 0) !== 0
        )
          ? Number(it.discount)
          : undefined,
        ...(it.locked
          ? { boxes: it.storedBoxes ?? 0, pieces: it.storedPieces ?? 0 }
          : // Row 688: any boxed line posts its split, product or not; a bare qty re-bills qty × box price.
            it.unitsPerBox && boxes != null
            ? { boxes, pieces: pieces ?? 0 }
            : {}),
        // SA-189: only an operator-attested pack is ever sent.
        ...(it.attestedPack ? { unitsPerBox: it.attestedPack } : {}),
        ...reasonPayload(it),
        // Round-trip the BUY_N_GET_M snapshot — the server replaces every line.
        ...(freeUnits > 0 ? { promoFreeUnits: freeUnits } : {}),
        // Round-trip the per-line note — the server recreates all items on update.
        ...(it.notes?.trim() ? { notes: it.notes.trim() } : {}),
      };
    }),
  };
}

const blank = (v: unknown) => v == null || v === "" || v === 0;

/**
 * W-3531: the same body for a ready-made access, whose invoice answer is a list of open fields. A stored field the answer
 * did not carry is left out, never sent back as empty or zero: the server keeps what it has. A new line has no stored
 * field: it goes as typed, a price of 0 too, but for the tax rate, which the server sets where the field isn't drawn
 * (`short`).
 */
export function servedOnly(
  input: Parameters<typeof editBody>[0],
  short = true,
): ReturnType<typeof editBody> {
  const served = <T extends object>(sent: T, stored: object = {}): T =>
    Object.fromEntries(
      Object.entries(sent).filter(
        // boxes and pieces are his own count
        ([key, v]) => !blank(v) || key in stored || key === "boxes" || key === "pieces",
      ),
    ) as T;
  const body = served(editBody(input), input.current);
  const lines = input.current?.items ?? [];
  return {
    ...body,
    items: body.items.map((it) => {
      const stored = it.id && lines.find((l) => l.id === it.id);
      if (stored) return served(it, stored);
      if (!short) return it;
      const { taxRate: _server, ...line } = it;
      return line;
    }),
  };
}
