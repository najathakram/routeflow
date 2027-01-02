import {
  computeInvoiceLineTotal,
  gaveWay,
  giveWay,
  isNsfLine,
  roundMoney,
  storedUnitSplit,
  unitLineCount,
  type InvoiceTotalsLine,
} from "@routeflow/pricing";
import { lineFreeUnits, lineSplit, type LineItemState } from "./edit-body";

/** W-3832: a unit line nobody changed keeps its row's quantity and amount, whatever its split says: `sentPieces` on the server. */
function unchangedLine({ storedLine: row, ...it }: LineItemState) {
  if (row?.subtotal == null || it.unitLabel !== row.unitLabel?.trim()) return null;
  // the count the form opened with: with no size stored, the row's own
  const count = row.unitsPerBox == null ? Number(row.boxes ?? row.qty) : (unitLineCount(row) ?? 0);
  if (Number(it.qty) !== count || it.discount !== Number(row.lineDiscount ?? row.discount ?? 0))
    return null;
  if (roundMoney(Number(it.unitPrice)) !== roundMoney(Number(row.unitPrice))) return null;
  const unitsPerBox = Number(row.unitsPerBox) || null;
  const line = { qty: Number(row.qty), boxes: row.boxes, pieces: row.pieces, unitsPerBox };
  const priced = computeInvoiceLineTotal({ ...line, unitPrice: it.unitPrice });
  return { ...line, freeUnits: 0, discount: roundMoney(priced - Number(row.subtotal)) };
}

const typedLine = (it: LineItemState): InvoiceTotalsLine => {
  // W-2801: 3 Cases + 8 pcs is priced on its 44 pieces while its count stays, as the server stores it.
  const kept = storedUnitSplit(it, it.storedLine);
  return {
    unitPrice: Number(it.unitPrice),
    ...(kept ?? { qty: Number(it.qty), ...lineSplit(it) }),
    unitsPerBox: kept ? Number(it.storedLine?.unitsPerBox) : (it.unitsPerBox ?? null),
    // BUY_N_GET_M: free whole units come off before pricing, exactly like the server.
    freeUnits: lineFreeUnits(it),
    discount: Number(it.discount),
    taxRate: Number(it.taxRate),
    isNsf: isNsfLine(it), // SA-1141 R1: a fee line is not goods
    ...unchangedLine(it),
  };
};

/** W-3647: a typed discount larger than its line: Save refuses it. The line's own one gives way at 0.00 instead. */
export const overDiscounted = (it: LineItemState) =>
  Number(it.discount) !== it.fullDiscount && computeInvoiceLineTotal(typedLine(it)) < 0;

/**
 * The pricing-helper view of a line: boxed split, BUY_N_GET_M free units, discount, tax rate. A discount never takes a line
 * below 0.00 (W-3647); only a row saved below it, as an older invoice can hold, shows as it was saved.
 */
export function toTotalsLine(it: LineItemState): InvoiceTotalsLine {
  const line = typedLine(it);
  if (computeInvoiceLineTotal(line) >= 0) return line;
  if (it.fullDiscount == null && line.discount === it.savedBelow) return line;
  return { ...line, discount: Math.max(0, computeInvoiceLineTotal({ ...line, discount: 0 })) };
}

/** Post-discount line total, boxed-aware, rounded — same basis the server stores. */
export function lineTotal(it: LineItemState): number {
  return computeInvoiceLineTotal(toTotalsLine(it));
}

/** A line as `refit` counts it: its amount, what it is worth, and the discount in its box. */
export function worthOf(it: LineItemState) {
  const [was, full] = [lineTotal(it), Number(it.discount)];
  return { was, own: was + Math.max(0, Math.min(full, Number(toTotalsLine(it).discount))), full };
}

/** What each line takes back beside `off`, the invoice's discount, as `refit` saves it: at most the discount in its box. */
export function takenBack(
  lines: LineItemState[],
  off: number,
  ofOrder: (it: LineItemState) => unknown, // a fee isn't
  saved?: {
    discount?: unknown;
    items?: { orderItemId?: string | null; subtotal?: unknown }[];
  } | null,
): number[] {
  const rows = lines.map((it) => (ofOrder(it) ? worthOf(it) : { was: 0, own: 0, full: 0 }));
  const again = gaveWay(
    (saved?.items ?? []).filter((r) => r.orderItemId),
    saved?.discount,
  );
  return giveWay(rows, off, again).map((to, i) => to - rows[i]!.was);
}
