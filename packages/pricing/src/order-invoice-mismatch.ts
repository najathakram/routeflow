/**
 * B1659 PR-D (decision INV-1, SA amendment: lives in @routeflow/pricing): is an order out of step with its live
 * invoices? PURE: no reads, no writes, never a gate (Bug R10). The api finder, the daily report, the office badge and the
 * read-only script all read this one predicate; there is no second copy and no SQL twin.
 *
 *  - BROKEN_LINK (high): an order-like line on a live invoice (the shared `orderLineTest`) with no orderItemId, or one
 *    pointing at a line that is not one of this order's live lines. NSF and hand-added fee lines are exempt.
 *  - COUNTER_DRIFT (high): what linked invoice lines bill differs from the line's invoicedQty.
 *  - OVER_BILLED (high): linked lines bill more than the line's quantity.
 *  - DELIVERED_UNBILLED (high): linked lines bill less than was delivered, and ONLY once the order is DELIVERED (no stop
 *    audit row is needed: S-29). Chair ruling 2026-12-04 (D-41d): `settleOrderInvoice` bills the remainder at DELIVERED, so
 *    before that a delivered-but-unbilled line is a deliberate partial waiting for its remainder. Flagging it would
 *    tell the office to bill it and the remainder would bill it twice. The other high codes read in any status.
 *    "Delivered" here is `billableDeliveredQty`: capped at the line's qty, the same figure Update from order bills (W-2142),
 *    so a line the clerk cut below what was handed over never blocks a send that nothing could cure.
 *  - DELIVERED_NOT_BILLED (medium, never refuses): handed over more than the line's qty, and the line is billed in full.
 *  - LINE_MONEY_DIFF (medium): a fully billed line whose stored invoice-line subtotals do not sum to its own.
 *  - PARTIAL_OPEN (info): a line billed in part, the rest still to bill.
 *
 * Stored subtotals only: nothing is re-priced here. `null` means in step.
 */
import { orderLineTest } from "./order-line-test";
import { roundMoney } from "./pricing";

export type MismatchCode =
  | "BROKEN_LINK"
  | "COUNTER_DRIFT"
  | "OVER_BILLED"
  | "DELIVERED_UNBILLED"
  | "DELIVERED_NOT_BILLED"
  | "LINE_MONEY_DIFF"
  | "PARTIAL_OPEN";
export type MismatchSeverity = "high" | "medium" | "info";

export const MISMATCH_SEVERITY: Readonly<Record<MismatchCode, MismatchSeverity>> = {
  BROKEN_LINK: "high",
  COUNTER_DRIFT: "high",
  OVER_BILLED: "high",
  DELIVERED_UNBILLED: "high",
  DELIVERED_NOT_BILLED: "medium",
  LINE_MONEY_DIFF: "medium",
  PARTIAL_OPEN: "info",
};

type Num = number | string | { toString(): string } | null | undefined;

export interface MismatchOrder {
  id: string;
  status: string;
  /** The order's live (non-CANCELLED) lines. */
  lines: Array<{
    id: string;
    name?: string | null;
    productId?: string | null;
    qty: Num;
    deliveredQty: Num;
    invoicedQty: Num;
    subtotal: Num;
  }>;
}

export interface MismatchInvoice {
  id: string;
  status: string;
  items: Array<{
    id: string;
    orderItemId: string | null;
    productId?: string | null;
    systemKind?: string | null;
    description: string;
    qty: Num;
    subtotal: Num;
  }>;
}

export interface MismatchFinding {
  code: MismatchCode;
  severity: MismatchSeverity;
  orderItemId?: string;
  invoiceId?: string;
  invoiceItemId?: string;
  invoiceStatus?: string;
}

export interface MismatchReport {
  orderId: string;
  /** True when any finding is high: the order needs review. */
  high: boolean;
  findings: MismatchFinding[];
}

const EPS = 0.0005; // quantities are Decimal(10,3)
/** The billing moment: `settleOrderInvoice` bills an order's remainder when it reaches DELIVERED. */
const BILLING_MOMENT_STATUS = "DELIVERED";
const n = (v: Num): number => Number(v ?? 0) || 0;

/**
 * W-2142: the DELIVERED_NOT_BILLED rule in one place (the predicate and the order page read it): at the billing moment, how
 * many were handed over beyond the line's qty when the line is billed in full; 0 otherwise.
 */
export function deliveredNotBilledQty(
  orderStatus: string,
  qty: Num,
  delivered: Num,
  billed: Num,
): number {
  if (orderStatus !== BILLING_MOMENT_STATUS) return 0;
  const extra = n(delivered) - n(qty);
  return extra > EPS && n(billed) + EPS >= billableDeliveredQty(qty, delivered) ? extra : 0;
}

/** W-2142: the quantity of a delivered line that can be billed: what was handed over, never above the line's qty, never below 0. */
export function billableDeliveredQty(qty: Num, delivered: Num): number {
  return Math.max(0, Math.min(n(qty), n(delivered)));
}

/**
 * `invoices` are the order's live (non-VOID) invoices, for BROKEN_LINK. `billedLines` are every live invoice line that
 * points at one of the order's lines, on whatever invoice (a grouped or batch invoice included); it defaults to the
 * linked lines of `invoices`.
 */
export function orderInvoiceMismatch(
  order: MismatchOrder,
  invoices: readonly MismatchInvoice[],
  billedLines?: ReadonlyArray<{ orderItemId: string | null; qty: Num; subtotal: Num }>,
): MismatchReport | null {
  const findings: MismatchFinding[] = [];
  const add = (code: MismatchCode, at: Omit<MismatchFinding, "code" | "severity">) =>
    findings.push({ code, severity: MISMATCH_SEVERITY[code], ...at });

  const live = new Set(order.lines.map((l) => l.id));
  const isOrderLine = orderLineTest(order.lines);
  for (const inv of invoices) {
    for (const it of inv.items) {
      const unlinked = !it.orderItemId && isOrderLine(it);
      const dangling = !!it.orderItemId && !live.has(it.orderItemId);
      if (unlinked || dangling)
        add("BROKEN_LINK", { invoiceId: inv.id, invoiceItemId: it.id, invoiceStatus: inv.status });
    }
  }

  const billed = new Map<string, { qty: number; money: number; count: number }>();
  const linked = billedLines ?? invoices.flatMap((i) => i.items.filter((it) => it.orderItemId));
  for (const it of linked) {
    if (!it.orderItemId || !live.has(it.orderItemId)) continue;
    const b = billed.get(it.orderItemId) ?? { qty: 0, money: 0, count: 0 };
    b.qty += n(it.qty);
    b.money += n(it.subtotal);
    b.count += 1;
    billed.set(it.orderItemId, b);
  }

  const atBillingMoment = order.status === BILLING_MOMENT_STATUS;
  for (const l of order.lines) {
    const b = billed.get(l.id) ?? { qty: 0, money: 0, count: 0 };
    const qty = n(l.qty);
    const at = { orderItemId: l.id };
    if (Math.abs(b.qty - n(l.invoicedQty)) > EPS) add("COUNTER_DRIFT", at);
    if (b.qty > qty + EPS) add("OVER_BILLED", at);
    if (atBillingMoment) {
      if (b.qty + EPS < billableDeliveredQty(qty, l.deliveredQty)) add("DELIVERED_UNBILLED", at);
      else if (deliveredNotBilledQty(order.status, qty, l.deliveredQty, b.qty) > 0)
        add("DELIVERED_NOT_BILLED", at);
    }
    if (b.count > 0 && Math.abs(b.qty - qty) <= EPS) {
      if (Math.abs(roundMoney(b.money) - roundMoney(n(l.subtotal))) > 0.005)
        add("LINE_MONEY_DIFF", at);
    } else if (b.qty > EPS && b.qty < qty) {
      add("PARTIAL_OPEN", at);
    }
  }

  if (findings.length === 0) return null;
  return { orderId: order.id, high: findings.some((f) => f.severity === "high"), findings };
}
