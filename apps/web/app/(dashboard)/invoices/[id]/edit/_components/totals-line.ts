import {
  computeInvoiceLineTotal,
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

/** The pricing-helper view of a line: boxed split, BUY_N_GET_M free units, discount, tax rate. */
export function toTotalsLine(it: LineItemState): InvoiceTotalsLine {
  // W-2801: 3 Cases + 8 pcs is priced on its 44 pieces while its count stays, as the server stores it.
  const kept = storedUnitSplit(it, it.storedLine);
  const line = {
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
  if (line.discount !== it.fullDiscount) return line; // a typed one is taken as typed
  const worth = computeInvoiceLineTotal({ ...line, discount: 0 });
  return { ...line, discount: Math.min(line.discount, worth) }; // W-3647: it gives way at 0.00, as the server saves it
}
