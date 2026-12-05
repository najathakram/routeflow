import { orderLineTest, roundMoney } from "@routeflow/pricing";
import type {
  UpdateFromOrderChoice,
  UpdateFromOrderFigures,
  UpdateFromOrderRow,
} from "@routeflow/types";

// B1659 PR-C1 (panel 2026-12-04, cross round): the pure row plan of "Update from order". Pairs the draft's lines with
// the order's live lines (the stored link first; else one product, or one custom name, F1), classifies each row and
// checks the choices. Money is compared on stored subtotals, never re-derived. No default choice is ever set.

export interface PlanInvoiceLine extends UpdateFromOrderFigures {
  id: string;
  productId: string | null;
  description: string;
  orderItemId: string | null;
  unitsPerBox: number | null;
  nsf: boolean;
}

export interface PlanOrderLine {
  id: string;
  productId: string | null;
  /** A custom line's name (product-less order line). */
  name: string | null;
  description: string;
  /** What the draft would bill: the line's target minus `billedElsewhere`, priced by the one copier. */
  bill: UpdateFromOrderFigures;
  billedElsewhere: number;
  unitsPerBox: number | null;
}

export interface UpdateFromOrderPlan {
  rows: Array<UpdateFromOrderRow & { invoiceIds: string[]; orderItemId: string | null }>;
  /** Keys of rows that need a choice and have none (or one they do not allow). */
  missing: string[];
}

const ALLOWED: Record<string, UpdateFromOrderChoice[]> = {
  DIFFERS: ["KEEP_INVOICE", "USE_ORDER"],
  GROUP: ["USE_ORDER"],
  UNPAIRED: ["KEEP_AS_EXTRA", "REMOVE"],
};

const sumFigures = (lines: UpdateFromOrderFigures[]): UpdateFromOrderFigures => {
  const qty = lines.reduce((s, l) => s + l.qty, 0);
  const subtotal = roundMoney(lines.reduce((s, l) => s + l.subtotal, 0));
  return { qty, unitPrice: lines.length === 1 ? lines[0].unitPrice : 0, subtotal };
};

const samePack = (a: number | null, b: number | null) => a == null || b == null || a === b;

/** The order lines as the ONE pairing rule reads them: id, product, and the name of a product-less (custom) line only. */
export const pairingLines = (
  lines: ReadonlyArray<{ id: string; productId?: string | null; name?: string | null }>,
) =>
  lines.map((l) => ({
    id: l.id,
    productId: l.productId ?? null,
    name: l.productId ? null : (l.name ?? null),
  }));

/**
 * The ONE pairing rule (draft lines, and sibling lines for "billed elsewhere"): a live link first; else exactly one live
 * order line of the same product, or for a product-less line exactly one live custom line of the same name. Two or more
 * hits are `ambiguous` (never attributed); an NSF line pairs with nothing.
 */
export function pairOf(
  it: Pick<PlanInvoiceLine, "productId" | "description" | "orderItemId" | "nsf">,
  order: ReadonlyArray<Pick<PlanOrderLine, "id" | "productId" | "name">>,
  live: ReadonlySet<string>,
): { id: string | null; ambiguous: boolean } {
  if (it.nsf) return { id: null, ambiguous: false };
  if (it.orderItemId && live.has(it.orderItemId)) return { id: it.orderItemId, ambiguous: false };
  const hits = it.productId
    ? order.filter((o) => o.productId === it.productId)
    : order.filter((o) => !o.productId && o.name === it.description);
  return { id: hits.length === 1 ? hits[0].id : null, ambiguous: hits.length > 1 };
}

/**
 * The live order lines `pairOf` pairs one invoice line to, asked about one candidate at a time, in order-line order: the
 * group an AMBIGUOUS line could belong to. The same rule, never a second pairing body.
 */
export const pairGroup = (
  it: Pick<PlanInvoiceLine, "productId" | "description" | "orderItemId" | "nsf">,
  order: ReadonlyArray<Pick<PlanOrderLine, "id" | "productId" | "name">>,
): string[] => order.filter((o) => pairOf(it, [o], new Set([o.id])).id === o.id).map((o) => o.id);

export function planUpdateFromOrder(input: {
  invoice: PlanInvoiceLine[];
  order: PlanOrderLine[];
  choices?: Record<string, UpdateFromOrderChoice>;
}): UpdateFromOrderPlan {
  const { invoice, order, choices = {} } = input;
  const live = new Set(order.map((o) => o.id));
  const isOrderLine = orderLineTest(order.filter((o) => !o.productId));
  const byOrderLine = new Map<string, PlanInvoiceLine[]>();
  const rows: UpdateFromOrderPlan["rows"] = [];
  const base = (key: string, description: string) => ({
    key,
    description,
    billedElsewhere: 0,
    allowed: [] as UpdateFromOrderChoice[],
    choice: null,
    orderDelta: null,
    lowersOrderLine: false,
    orderItemId: null as string | null,
  });

  const loose: PlanInvoiceLine[] = [];
  for (const it of invoice) {
    if (it.nsf) continue; // untouched, never a row
    const pair =
      isOrderLine(it) || (it.orderItemId && live.has(it.orderItemId))
        ? pairOf(it, order, live).id
        : null;
    if (pair) byOrderLine.set(pair, [...(byOrderLine.get(pair) ?? []), it]);
    else loose.push(it);
  }

  for (const o of order) {
    const lines = byOrderLine.get(o.id) ?? [];
    if (!lines.length && o.bill.qty <= 0) continue;
    const row = { ...base(`order:${o.id}`, o.description), orderItemId: o.id };
    const billedElsewhere = o.billedElsewhere;
    if (!lines.length) {
      rows.push({
        ...row,
        kind: "WILL_ADD",
        billedElsewhere,
        invoice: null,
        order: o.bill,
        invoiceIds: [],
      });
      continue;
    }
    const figures = sumFigures(lines);
    const same =
      lines.length === 1 &&
      figures.qty === o.bill.qty &&
      figures.subtotal === roundMoney(o.bill.subtotal) &&
      samePack(lines[0].unitsPerBox, o.unitsPerBox);
    const kind = lines.length > 1 ? "GROUP" : same ? "MATCH" : "DIFFERS";
    rows.push({
      ...row,
      kind,
      billedElsewhere,
      allowed: ALLOWED[kind] ?? [],
      invoice: figures,
      ...(kind === "GROUP"
        ? {
            invoiceLines: lines.map(({ qty, unitPrice, subtotal }) => ({
              qty,
              unitPrice,
              subtotal,
            })),
          }
        : {}),
      order: o.bill,
      invoiceIds: lines.map((l) => l.id),
    });
  }

  for (const it of loose) {
    const kind = isOrderLine(it) ? "UNPAIRED" : "KEPT_FEE";
    const { qty, unitPrice, subtotal } = it;
    rows.push({
      ...base(`invoice:${it.id}`, it.description),
      kind,
      allowed: ALLOWED[kind] ?? [],
      invoice: { qty, unitPrice, subtotal },
      order: null,
      invoiceIds: [it.id],
    });
  }

  const missing: string[] = [];
  for (const r of rows) {
    if (!r.allowed.length) continue;
    const c = choices[r.key];
    if (!c || !r.allowed.includes(c)) {
      missing.push(r.key);
      continue;
    }
    r.choice = c;
    r.orderDelta = orderDeltaOf(r, c);
    r.lowersOrderLine = c === "KEEP_INVOICE" && (r.orderDelta < 0 || r.invoice!.qty < r.order!.qty);
  }
  return { rows, missing };
}

/** How the order line moves under a choice: Keep invoice writes the invoice's figures back; Keep as extra adds a line. */
function orderDeltaOf(r: UpdateFromOrderRow, c: UpdateFromOrderChoice): number {
  if (c === "KEEP_INVOICE") return roundMoney(r.invoice!.subtotal - r.order!.subtotal);
  if (c === "KEEP_AS_EXTRA") return r.invoice!.subtotal;
  return 0;
}
