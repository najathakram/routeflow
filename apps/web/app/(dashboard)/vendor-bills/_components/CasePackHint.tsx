import { flushSync } from "react-dom";
import { DEFAULT_PACK_LABEL, billLineUnit, costPerSellingUnit } from "@routeflow/pricing";
import { usePurchaseOrder } from "@/lib/api/inventory";
import { boxCostOnPieces, toPieces } from "@/lib/bill-case-prefill";
import { fmt } from "@/lib/formatting";
import { scheduleScannerRefocus } from "@/lib/refocus-scanner";
import { isTouchFirst } from "@/lib/touch-first";

/** What the case line reads and writes on a bill line. */
export interface CaseRow {
  productId: string;
  qty: string;
  unitCost: string;
  packSize?: number | string;
  unitLabel?: string | null;
  locked?: boolean;
  suspectCost?: boolean;
  /** Pcs/case came from a tap, not from typing: it leaves with its product (W-2347). */
  packTapped?: boolean;
  /** Typed in the cost box, or saved on the bill: a tap never changes it (W-3180). */
  costTyped?: boolean;
  /** The purchase order's agreed price: never replaced by the product's last cost. */
  orderCost?: boolean;
  /** The case line as it stood before "n pieces", for the way back. */
  /** `piece`: the unrounded cost of one, set when the tap converted a filled cost. */
  casesWas?: { packSize: number; packTapped?: boolean; suspectCost?: boolean; piece?: number };
  boxCost?: number; // the piece cost the box cost note's button set, until one is typed (W-3581)
}

type CasePatch = Pick<CaseRow, "packTapped" | "casesWas" | "suspectCost" | "boxCost"> & {
  packSize?: number;
  unitCost?: string;
};

type OrderLine = { productId: string; qtyOrdered: number | string; unitCost?: number | string };
type OrderItems = ReadonlyArray<OrderLine>;

/** Rows filled from a purchase order carry its price. */
export const ofOrder = <T,>(rows: T[]) => rows.map((r) => ({ ...r, orderCost: true }));

/** The linked order's lines: undefined with no order, null while the page cannot see them. */
export const orderItemsOf = (
  id: string,
  orders: ReadonlyArray<object | null>,
): OrderItems | null | undefined => {
  if (!id) return undefined;
  const found = orders.find((o) => (o as { id?: string } | null)?.id === id);
  return (found as { items?: OrderItems } | undefined)?.items ?? null;
};

/**
 * A saved bill's order, read by id. While loading: null, so no button appears and then vanishes. Failed or not
 * allowed to read it: as with no order, and Save judges it.
 */
export function useOrderItems(id?: string): OrderItems | null | undefined {
  const { data, isError } = usePurchaseOrder(id ?? null);
  const items = (data as { items?: OrderItems } | undefined)?.items;
  if (!id || (isError && !items)) return undefined;
  return items ?? null;
}

/**
 * A pack put there by a tap leaves with its product, so the new one is judged fresh (W-2347). Spread over the
 * old row, before the patch: the new product's own prefill still wins. A typed pack stays. A cost the patch
 * fills is RouteFlow's; one carried over to another product is left alone.
 */
export const tappedPackLeaves = <Blank,>(
  row: Omit<CaseRow, "qty" | "unitCost">,
  patch: { productId?: string; unitCost?: string; packSize?: number | string; costTyped?: boolean },
  blank: Blank,
) => {
  if (patch.productId === undefined) {
    if (patch.costTyped) return { boxCost: undefined };
    // A cost the tap converted is priced from its piece cost for any Pcs/case, typed or tapped (blank is 1).
    const piece = row.casesWas?.piece;
    if (!("packSize" in patch) || "unitCost" in patch || row.costTyped || !piece) return {};
    const n = Math.max(Math.trunc(Number(patch.packSize) || 0), 1);
    return { unitCost: costPerSellingUnit(piece, n).toFixed(4) };
  }
  const swapped = patch.productId !== row.productId;
  return {
    ...("unitCost" in patch
      ? { costTyped: false, orderCost: false }
      : swapped
        ? { costTyped: true, orderCost: false }
        : {}),
    ...(swapped ? { casesWas: undefined, boxCost: undefined } : {}),
    ...(swapped && row.boxCost ? { touched: false } : {}), // the next product fills its own cost
    // A pick that fills Pcs/case is not the tap: "n pieces" comes with it.
    ...("packSize" in patch ? { packTapped: false } : {}),
    ...(swapped && row.packTapped ? { packSize: blank, packTapped: false } : {}),
  };
};

/**
 * The unit over the Qty: what the line counts, not what the product sells by. A case line counts boxes (a bare
 * "piece" invites 50 cases for 10 boxes); a case-sold product's other lines count pieces.
 */
export const qtyUnitWord = (
  row: { unit: string; unitLabel?: string; packSize?: number },
  caseSold: boolean,
) => {
  const u = billLineUnit(row);
  if (u.stated) return row.unit;
  if (u.boxed) return DEFAULT_PACK_LABEL;
  return caseSold ? "piece" : row.unit;
};

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const times = (qty: number, pack: number) => Number((qty * pack).toFixed(3));

/**
 * The line under a case-sold product. With a Pcs/case it says what it books and offers "n pieces" (W-3180), then
 * the way back. With none it books its qty as PIECES, so it asks and fills the box on one tap (W-2347), unless a
 * linked order allows fewer pieces than that (W-3181). Never blocks Save. The ask is quiet for a cost at or below
 * what one piece SELLS for (a piece price); the average cost is not read, because an earlier booking like this
 * one has already skewed it.
 */
function PackLine({
  row,
  rows,
  orderItems,
  products,
  inputId,
  onUse,
  className = "",
}: {
  row: CaseRow;
  /** Every line of the bill: lines of one product share what the order allows. */
  rows: ReadonlyArray<CaseRow>;
  orderItems?: OrderItems | null;
  linked?: boolean; // to an order, also when reading it failed
  /** The lines' products, from the form's one `useProductsByIds` read. */
  products: ReadonlyArray<{
    id: string;
    name?: string;
    unitsPerBox?: number | null;
    pricePerUnit?: number | string | null;
    averageCost?: number | string | null;
    standardCost?: number | string | null;
  }>;
  /** The Pcs/case box: after the ask's tap it has the focus and its number is selected. */
  inputId: string;
  onUse: (patch: CasePatch) => void;
  className?: string;
}) {
  const { packSize, qty, unitCost, casesWas, packTapped } = row;
  // A lot or locked line states its own unit: its pack is not the person's to change.
  if (row.unitLabel || row.locked) return null;
  const product = products.find((p) => p.id === row.productId);
  const upb = Math.trunc(Number(product?.unitsPerBox ?? 0));
  if (!product || !(upb > 1)) return null;
  // Truncated as the save does: the words state the count that is booked.
  const pack = Math.trunc(Number(packSize) || 0);
  const n = Number(qty);
  let said: string;
  let detail = "";
  let button = "";
  let tap: () => void;

  if (pack > 1) {
    said = "Booking by the case.";
    if (n > 0) {
      detail = `${count(n, "case")} = ${count(times(n, pack), "piece")}`;
      // None for the order's own case price (no piece price here), nor right after the ask: a double
      // tap on it would land on this button and undo it.
      if (!packTapped && (!row.orderCost || row.costTyped)) button = count(n, "piece");
    }
    tap = () => onUse(toPieces(row, product));
  } else if (pack === 1 && packTapped && casesWas) {
    said = "Booking by the piece.";
    if (n > 0) {
      detail = count(n, "piece");
      button = count(n, "case");
    }
    // No cost here: a converted one is re-priced for the pack, any other was never changed.
    tap = () =>
      onUse({
        packSize: casesWas.packSize,
        packTapped: casesWas.packTapped,
        suspectCost: casesWas.suspectCost,
      });
  } else {
    // A typed 1 is an answer too: sold by the piece.
    if (pack >= 1) return null;
    // Compared only, never stored or sent: unrounded, so a cheap piece price is not rounded away.
    const pieceSells = Number(product.pricePerUnit ?? 0) / upb;
    if (unitCost !== "" && pieceSells > 0 && Number(unitCost) <= pieceSells) return null;
    if (orderItems !== undefined) {
      if (orderItems === null) return null;
      // As the server's gate counts (assertBillWithinPo): pieces per product, over every line of both.
      const allowed = orderItems
        .filter((i) => i.productId === row.productId)
        .reduce((sum, i) => sum + Number(i.qtyOrdered), 0);
      const others = rows
        .filter((r) => r !== row && r.productId === row.productId)
        .reduce((sum, r) => {
          const unit = billLineUnit({ packSize: Number(r.packSize), unitLabel: r.unitLabel });
          return sum + (Number(r.qty) || 1) * unit.factor;
        }, 0);
      // A quantity the page cannot read makes this false: no ask.
      if (!((Number(qty) || 1) * upb + others - allowed < 1e-6)) return null;
    }
    said = `This product comes ${upb} to a case.`;
    if (Number.isInteger(n) && n > 0)
      detail = `Did you mean ${count(n, "case")} (${n * upb} pieces)?`;
    button = `Use cases of ${upb}`;
    tap = () => {
      flushSync(() => onUse({ packSize: upb, packTapped: true }));
      const box = document.getElementById(inputId) as HTMLInputElement | null;
      box?.focus();
      box?.select(); // typing replaces the number instead of adding to it
    };
  }

  // One shape for all three, so the button keeps the focus when its words change.
  return (
    <div className={`flex min-h-9 flex-wrap items-center gap-2 text-xs text-navy ${className}`}>
      <p className="min-w-0 break-words">
        {/* Only the fixed sentence is live: it is read when it appears, not on every quantity key. */}
        <span role="status">{said}</span>
        {detail && ` ${detail}`}
      </p>
      {button && (
        <button
          type="button"
          aria-label={pack >= 1 && product.name ? `${button}, ${product.name}` : undefined}
          onClick={() => tap()}
          className="min-h-9 rounded border border-brand-500 bg-white px-3 py-1.5 font-medium text-brand-600 hover:bg-brand-50 focus:outline-none focus:ring-2 focus:ring-brand-500"
        >
          {button}
        </button>
      )}
    </div>
  );
}

type HintProps = Parameters<typeof PackLine>[0];

/** A filled piece cost that may be a whole box's: asks, and a press sets the piece cost Pcs/case follows (W-3581). */
function BoxCostNote({ row, products, orderItems, linked, onUse, className }: HintProps) {
  const product = products.find((p) => p.id === row.productId);
  const note = product && boxCostOnPieces(row, product, linked ? (orderItems ?? null) : orderItems);
  if (!note) return null;
  const { box, pieces, use, piece } = note;
  const button = use && `For the box: use ${fmt(use)}`;
  return (
    <div className={`flex flex-wrap items-center gap-2 text-xs text-navy/70 ${className ?? ""}`}>
      <p role="status" className="min-w-0 break-words">
        {`Is ${fmt(+row.unitCost)} for ${count(pieces, "piece")} or for a box of ${box}?`}
      </p>
      {use && (
        <button
          type="button"
          aria-label={product.name && `${button}, ${product.name}`}
          onMouseDown={(e) => e.preventDefault()} // a tap keeps the cursor in the scan box
          onClick={() => {
            const casesWas = { packSize: pieces, ...row.casesWas, piece };
            onUse({ unitCost: use.toFixed(4), casesWas, boxCost: piece });
            // The next scan counts. On a phone the keyboard would open.
            const current = document.getElementById("vb-scan") as HTMLInputElement | null;
            if (!isTouchFirst()) scheduleScannerRefocus({ current }, 0, { preventScroll: true });
          }}
          className="min-h-9 rounded border border-brand-500 bg-white px-3 py-1.5 font-medium text-brand-600 hover:bg-brand-50 focus:outline-none focus:ring-2 focus:ring-brand-500"
        >
          {button}
        </button>
      )}
    </div>
  );
}

export const CasePackHint = (props: HintProps) => (
  <>
    <BoxCostNote {...props} />
    <PackLine {...props} />
  </>
);
