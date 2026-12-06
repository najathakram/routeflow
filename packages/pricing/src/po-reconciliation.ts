import { billLineUnit } from "./bill-line-unit";
import { fromCents, toCents } from "./cents";
import { storedPOLineTotal } from "./po-display-total";
import { derivedCaseCost } from "./po-line";
import { computeLineSubtotal, roundMoney } from "./pricing";

/**
 * W-1477 three-way match (PO vs received vs billed) per product. Pure: numbers or numeric strings in.
 * Groups by productId like the API gate (`po-bill-match.ts`); a product on 2+ PO lines is ONE row
 * (`poLineCount`). Null or unknown product bill lines go to `notOnPo`. Variance = billed - received in
 * INTEGER cents from two non-negative `toCents` values and is never zeroed: `within: true` (one cent or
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
  variance: ReconQtyValue & { within: boolean };
}
export interface PoReconciliation {
  rows: ReconRow[];
  notOnPo: Array<{ productId: string | null } & ReconQtyValue>;
  totals: { ordered: number; received: number; billed: number; variance: number };
}

const TOLERANCE_CENTS = 1;
const round3 = (n: number) => Math.round(Number((n * 1000).toFixed(4))) / 1000;
const num = (v: unknown) => Number(v) || 0;
const billValue = (b: ReconBillLine) => roundMoney((num(b.qty) || 1) * num(b.unitCost));
const billPieces = (b: ReconBillLine) => (num(b.qty) || 1) * billLineUnit(b).factor;

function receivedValue(l: ReconPoLine): number {
  const rcv = num(l.qtyReceived);
  const pack = Math.trunc(num(l.packSize));
  if (pack <= 1) return roundMoney(rcv * num(l.unitCost));
  const unitPrice = derivedCaseCost(num(l.unitCost), pack, {
    totalCost: l.totalCost == null || l.totalCost === "" ? null : num(l.totalCost),
    qtyOrdered: num(l.qtyOrdered),
  });
  const [boxes, pieces] = [Math.floor(rcv / pack), rcv % pack];
  // qty is required by the type and ignored when boxes/pieces are given
  return computeLineSubtotal({ unitPrice, qty: boxes, boxes, pieces, unitsPerBox: pack });
}

export function reconcilePoLines(po: ReconPoLine[], bill: ReconBillLine[]): PoReconciliation {
  type G = ReconRow & { rc: number; bc: number };
  const groups = new Map<string, G>();
  for (const l of po) {
    const zero = () => ({ qty: 0, value: 0 });
    const g: G = groups.get(l.productId) ?? {
      ...{ productId: l.productId, poLineCount: 0, rc: 0, bc: 0 },
      ...{ ordered: zero(), received: zero(), billed: zero() },
      variance: { ...zero(), within: true },
    };
    g.poLineCount += 1;
    g.ordered.qty = round3(g.ordered.qty + num(l.qtyOrdered));
    g.ordered.value = roundMoney(g.ordered.value + storedPOLineTotal(l));
    g.received.qty = round3(g.received.qty + num(l.qtyReceived));
    g.rc += toCents(receivedValue(l));
    groups.set(l.productId, g);
  }
  const notOnPo: PoReconciliation["notOnPo"] = [];
  let strayCents = 0;
  for (const b of bill) {
    const g = b.productId ? groups.get(b.productId) : undefined;
    const qty = round3(billPieces(b));
    if (g) {
      g.billed.qty = round3(g.billed.qty + qty);
      g.bc += toCents(billValue(b));
    } else {
      notOnPo.push({ productId: b.productId, qty, value: billValue(b) });
      strayCents += toCents(billValue(b));
    }
  }
  const t = { ordered: 0, received: 0, billed: strayCents, variance: strayCents };
  const rows = [...groups.values()].map(({ rc, bc, ...row }) => {
    const diff = bc - rc;
    const within = Math.abs(diff) <= TOLERANCE_CENTS;
    row.received.value = fromCents(rc);
    row.billed.value = fromCents(bc);
    const qty = round3(row.billed.qty - row.received.qty);
    row.variance = { qty, value: fromCents(diff), within };
    t.ordered += toCents(row.ordered.value);
    t.received += rc;
    t.billed += bc;
    t.variance += diff;
    return row;
  });
  const totals = Object.fromEntries(Object.entries(t).map(([k, v]) => [k, fromCents(v)]));
  return { rows, notOnPo, totals: totals as PoReconciliation["totals"] };
}
