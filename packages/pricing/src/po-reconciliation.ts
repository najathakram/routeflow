import { billLineAmount } from "./bill-line-amount";
import { billLineUnit } from "./bill-line-unit";
import { fromCents, toCents } from "./cents";
import { storedPOLineTotal } from "./po-display-total";
import { derivedCaseCost, round3 } from "./po-line";
import { computeLineSubtotal, prorateLineSubtotal, roundMoney } from "./pricing";

/**
 * W-1477 three-way match (PO vs received vs billed) per product. Pure: numbers or numeric strings in.
 * Groups by productId like the API gate (`po-bill-match.ts`); a product on 2+ PO lines is ONE row
 * (`poLineCount`). Null or unknown product bill lines go to `notOnPo`. Variance = billed - received in
 * INTEGER signed cents (sign x `toCents(|v|)`: bills can carry negative lines) and is never zeroed:
 * `valueWithinCent` (one cent or
 * less, PO_LINE_TOLERANCE) is a display flag only. Totals sum rounded line values; billed/variance add `notOnPo`.
 */
type N = number | string;
export interface ReconPoLine {
  productId: string;
  qtyOrdered: N;
  qtyReceived: N;
  unitCost: N;
  totalCost?: N | null;
  packSize?: N | null;
}
export interface ReconBillLine {
  productId: string | null;
  qty: N;
  unitCost: N;
  packSize?: N | null;
  unitLabel?: string | null;
}
export interface ReconQtyValue {
  qty: number;
  value: number;
}
export interface ReconRow {
  productId: string;
  poLineCount: number;
  ordered: ReconQtyValue;
  received: ReconQtyValue;
  billed: ReconQtyValue;
  variance: ReconQtyValue & { valueWithinCent: boolean; qtyMatched: boolean };
}
export interface PoReconciliation {
  rows: ReconRow[];
  notOnPo: Array<{ productId: string | null } & ReconQtyValue>;
  totals: {
    ordered: number;
    received: number;
    billed: number;
    variance: number;
    roundingCents: number;
  };
}

const TOLERANCE_CENTS = 1;
const num = (v: unknown) => Number(v) || 0;
const billPieces = (b: ReconBillLine) => (num(b.qty) || 1) * billLineUnit(b).factor;
/** Signed integer cents: toCents refuses a negative, and a discount or deposit-return line is one. */
const cents = (v: number) => (v < 0 ? -1 : 1) * toCents(Math.abs(roundMoney(v)));

function receivedValue(l: ReconPoLine): number {
  const rcv = num(l.qtyReceived);
  // The stored line total is the truth (R-029): pro-rate it, as billLinesFromPO builds the bill.
  if (l.totalCost != null && l.totalCost !== "")
    return prorateLineSubtotal(num(l.totalCost), rcv, num(l.qtyOrdered));
  const pack = Math.trunc(num(l.packSize));
  if (pack <= 1) return roundMoney(rcv * num(l.unitCost));
  const unitPrice = derivedCaseCost(num(l.unitCost), pack, { qtyOrdered: num(l.qtyOrdered) });
  const [boxes, pieces] = [Math.floor(rcv / pack), rcv % pack];
  // qty is required by the type and ignored when boxes/pieces are given
  return computeLineSubtotal({ unitPrice, qty: boxes, boxes, pieces, unitsPerBox: pack });
}

export function reconcilePoLines(po: ReconPoLine[], bill: ReconBillLine[]): PoReconciliation {
  type G = ReconRow & { rc: number; raw: number };
  const groups = new Map<string, G>();
  for (const l of po) {
    const zero = () => ({ qty: 0, value: 0 });
    const g: G = groups.get(l.productId) ?? {
      ...{ productId: l.productId, poLineCount: 0, rc: 0, raw: 0 },
      ...{ ordered: zero(), received: zero(), billed: zero() },
      variance: { ...zero(), valueWithinCent: true, qtyMatched: true },
    };
    g.poLineCount += 1;
    g.ordered.qty = round3(g.ordered.qty + num(l.qtyOrdered));
    g.ordered.value = roundMoney(g.ordered.value + storedPOLineTotal(l));
    g.received.qty = round3(g.received.qty + num(l.qtyReceived));
    g.rc += cents(receivedValue(l));
    groups.set(l.productId, g);
  }
  const notOnPo: PoReconciliation["notOnPo"] = [];
  let rawAll = 0;
  for (const b of bill) {
    const g = b.productId ? groups.get(b.productId) : undefined;
    const [qty, amount] = [round3(billPieces(b)), billLineAmount(b)];
    rawAll += amount;
    if (g) {
      g.billed.qty = round3(g.billed.qty + qty);
      g.raw += amount;
    } else {
      notOnPo.push({ productId: b.productId, qty, value: roundMoney(amount) });
    }
  }
  const t = { ordered: 0, received: 0, rows: 0 };
  const rows = [...groups.values()].map(({ rc, raw, ...row }) => {
    const diff = cents(raw) - rc;
    row.received.value = fromCents(rc);
    row.billed.value = fromCents(cents(raw));
    const qty = round3(row.billed.qty - row.received.qty);
    const [valueWithinCent, qtyMatched] = [Math.abs(diff) <= TOLERANCE_CENTS, qty === 0];
    row.variance = { qty, value: fromCents(diff), valueWithinCent, qtyMatched };
    t.ordered += cents(row.ordered.value);
    t.received += rc;
    t.rows += diff;
    return row;
  });
  // billed = billLinesTotal over every bill line (one rounding), so variance = billed - received exactly.
  // roundingCents (signed integer) = total variance - rows - notOnPo lines: the cents lost to rounding the
  // lines separately, so a panel footer (rows + notOnPo + rounding) visibly adds up to the total.
  const billed = cents(rawAll);
  const variance = billed - t.received;
  const roundingCents = variance - t.rows - notOnPo.reduce((a, x) => a + cents(x.value), 0);
  const totals = { ordered: fromCents(t.ordered), received: fromCents(t.received) };
  return {
    rows,
    notOnPo,
    totals: { ...totals, billed: fromCents(billed), variance: fromCents(variance), roundingCents },
  };
}
