/**
 * B1659 R-13 (decision amendment 2): THE exact-pair rule. An invoice line that lost its `orderItemId` may take a
 * link back only when it is the one invoice line for the one live order line it could mean, and quantity, rounded
 * stored subtotal and pack all agree. The relink and the back-sync stamp (apps/api invoice-line-relink.ts), Update
 * from order and the repair script call it; nothing here reads a database, so plain-node scripts can import it.
 *
 * What it never does: guess between two candidates, link a pair whose figures disagree (a link would let the
 * restate rewrite the invoice line to the order line's amounts), touch a line already linked, or look at an NSF or
 * hand-added fee line (those are not order lines: `orderLineTest`).
 *
 * `invoiceLines` are ALL lines of the order's live invoices (linked ones too: they claim their order line);
 * `orderLines` are all the order's lines (a CANCELLED one is never a candidate).
 */
import { roundMoney } from "./pricing";
import { orderLineTest, type OrderLineCandidate } from "./order-line-test";

export type LinkVerdictCode =
  "PAIR" | "LINE_MONEY_DIFF" | "QTY_DIFF" | "PACK_DIFF" | "AMBIGUOUS" | "NO_ORDER_LINE";

export interface LinkInvoiceLine extends OrderLineCandidate {
  id: string;
  orderItemId?: string | null;
  qty: unknown;
  subtotal: unknown;
  unitsPerBox?: unknown;
}

export interface LinkOrderLine {
  id: string;
  productId?: string | null;
  name?: string | null;
  status?: string | null;
  qty: unknown;
  subtotal: unknown;
  unitsPerBox?: unknown;
}

/** One row per UNLINKED order-like invoice line. `orderItemId` is the one candidate, or null when there is none or many. */
export interface LinkVerdict {
  invoiceItemId: string;
  orderItemId: string | null;
  verdict: LinkVerdictCode;
}

const QTY_EPSILON = 0.001;
const num = (v: unknown) => Number(v ?? 0);

export function exactLinkPairs(
  invoiceLines: ReadonlyArray<LinkInvoiceLine>,
  orderLines: ReadonlyArray<LinkOrderLine>,
): LinkVerdict[] {
  const live = orderLines.filter((l) => l.status !== "CANCELLED");
  const isOrderLine = orderLineTest(live);
  const candidatesOf = (i: LinkInvoiceLine) =>
    i.productId
      ? live.filter((l) => l.productId === i.productId)
      : live.filter((l) => !l.productId && l.name === i.description);

  const todo = invoiceLines.filter((i) => !i.orderItemId && isOrderLine(i));
  // who already claims each live order line: a linked invoice line, or an unlinked one whose only candidate it is
  const claims = new Map<string, number>();
  const claim = (id: string) => claims.set(id, (claims.get(id) ?? 0) + 1);
  for (const i of invoiceLines) if (i.orderItemId) claim(i.orderItemId);
  for (const i of todo) {
    const c = candidatesOf(i);
    if (c.length === 1) claim(c[0].id);
  }

  return todo.map((i): LinkVerdict => {
    const c = candidatesOf(i);
    if (c.length === 0) return { invoiceItemId: i.id, orderItemId: null, verdict: "NO_ORDER_LINE" };
    if (c.length > 1) return { invoiceItemId: i.id, orderItemId: null, verdict: "AMBIGUOUS" };
    const o = c[0];
    const verdict = ((): LinkVerdictCode => {
      if ((claims.get(o.id) ?? 0) > 1) return "AMBIGUOUS";
      if (num(i.unitsPerBox) !== num(o.unitsPerBox)) return "PACK_DIFF";
      if (Math.abs(num(i.qty) - num(o.qty)) > QTY_EPSILON) return "QTY_DIFF";
      if (roundMoney(num(i.subtotal)) !== roundMoney(num(o.subtotal))) return "LINE_MONEY_DIFF";
      return "PAIR";
    })();
    return { invoiceItemId: i.id, orderItemId: o.id, verdict };
  });
}
