import { BadRequestException } from "@nestjs/common";
import { giveWay, roundMoney } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { discountModeOf, stampDiscountMode } from "../common/discount-tax-mode";
import { isPaidBackCharge } from "../common/invoiced-sales";
import { sumInvoiceTotalsStrict } from "../common/money-invariants.util";
import { resolveLineUnits } from "../products/line-units";
import { requestsUnit } from "../orders/unit-line-build";
import {
  buildEditedLines,
  inheritHeldUnit,
  matchEditLines,
  orderSyncLines,
  withRowCategories,
  type EditedLine,
} from "./invoice-edit-plan";
import { ownSingles } from "./loose-line-pack";
import { zeroExemptCategoryTax } from "./manual-invoice-context";
import { isNsfLine } from "./nsf-line";

/**
 * IF-2p (invoice-first PR 18): the figure steps of an invoice items edit, in ONE writer-free module, so the save (under its
 * locks, `InvoicesService.update()`) and the "What changes" preview (no lock, `invoice-edit-preview.ts`) run the same
 * bodies and agree to the cent. Nothing here writes, locks or opens a transaction (pinned by
 * `invoice-edit-preview.pins.spec.ts` for the preview's own imports).
 */

/**
 * units_v1 (VU-4a, D3): a unit line is accepted only on an order-LESS DRAFT (resolveLineUnits below); a SENT or
 * order-linked one stays refused (the back-sync would write the unit onto the order line). The save and the preview ask it.
 */
export function assertNoUnitLineOnIssuedEdit(
  items: ReadonlyArray<{ unitLabel?: string | null; qty?: unknown }> | null | undefined,
  inv: { status: unknown; orderId?: string | null },
): void {
  if (items?.some(requestsUnit) && (inv.status !== "DRAFT" || inv.orderId))
    throw new BadRequestException("Selling by a unit can't be set on an invoice edit yet.");
  // W-2871: after the unit refusal, which has no code: the edit page then reads the invoice again (delivered meanwhile).
  // The body check lets a 0 through only with a unit name, for the sale edit, so here it is refused. A plain 0
  // is not: the body check refuses a request's, and a save made inside the server takes it, as before.
  if (items?.some((i) => i.qty === 0 && requestsUnit(i)))
    throw new BadRequestException({
      code: API_ERROR_CODES.INVOICE_SALE_LINE_REFUSED,
      message: "qty must not be less than 0.001",
    });
}

/** The two header money fields rounded to cents at intake (B1047): 10.005 must not store as 10.00 while the total counts 10.01. */
export const intakeMoney = (v: number | null | undefined, stored: unknown): number =>
  v != null ? roundMoney(v) : Number(stored ?? 0);

/**
 * A line's BOGO free units, carried through an edit like `boxes`/`pieces`/`notes` (without it an order-derived BOGO line
 * re-prices to full on save). Only WHOLE selling units count (boxes on a box-split line; qty otherwise), capped at
 * `units - 1`: the buyer always pays the N in every (N + M), the ceiling the order engine applies in `rescaleBogoFreeUnits`.
 */
export function clampLineFreeUnits(
  freeUnits: number | undefined,
  boxes: number | null,
  qty: number,
): number {
  const free = Math.max(0, Math.trunc(Number(freeUnits ?? 0) || 0));
  if (free <= 0) return 0;
  const wholeUnits = Math.trunc(Number(boxes != null ? boxes : qty) || 0);
  return Math.min(free, Math.max(0, wholeUnits - 1));
}

/**
 * SA-184/186: the payload matched to the invoice's stored rows (by id, never by productId), each line's unit decided by
 * the server ladder (VU-4a; a row already sold by a unit keeps its snapshot factor), then the edited lines built.
 * `beforeBuild` runs the save's refusals that judge the matches before any line is built (carrier, authored prices, NSF).
 */
export async function planEditedLines(a: {
  readDb: any;
  items: any[];
  storedRows: any[];
  restampRate: Parameters<typeof matchEditLines>[2];
  productMap: Map<string, any>;
  categoryMap: Map<string, any>;
  unitsByProduct: Map<string, any[]>;
  override: Parameters<typeof buildEditedLines>[0]["override"];
  warn: (m: string) => void;
  /** W-3647: an order's invoice: its own discount as stored, and as this save leaves it. */
  off?: [number, number];
  beforeBuild?: (matches: ReturnType<typeof matchEditLines>) => void;
}): Promise<{ matches: ReturnType<typeof matchEditLines>; editLines: EditedLine[] }> {
  const matches = matchEditLines(a.items, a.storedRows, a.restampRate);
  const [had, off] = a.off ?? [0, 0];
  // lines that gave way to the invoice's own discount take theirs back first
  if (had > 0 && roundMoney(a.storedRows.reduce((n, r) => n + Number(r.subtotal), 0)) <= had)
    for (const m of matches)
      if (Number(m.row?.lineDiscount ?? 0) > Number(m.row?.discount ?? 0)) m.untouched = false;
  a.beforeBuild?.(matches);
  const sent = inheritHeldUnit(a.items, matches); // SA-070: an absent label keeps a row's unit
  const resolved = sent.map((it, i) => {
    const held = matches[i].productChanged ? null : matches[i].row;
    return requestsUnit(it)
      ? resolveLineUnits(
          a.productMap.get(it.productId ?? "") ?? {},
          a.unitsByProduct.get(it.productId ?? "") ?? [],
          it,
          held as any,
        )
      : undefined;
  });
  const plan = {
    ownSingles: await ownSingles(a.readDb, a.storedRows),
    resolved,
    items: sent,
    stored: a.storedRows,
    matches,
    productMap: a.productMap,
    categoryMap: await withRowCategories(a.readDb, a.storedRows, a.categoryMap),
    clampFreeUnits: clampLineFreeUnits,
    warn: a.warn,
    override: a.override,
  };
  let editLines = buildEditedLines(plan);
  const lines = editLines.map(({ data, typed }, i) => {
    const was = Number(data.subtotal);
    const keeps = matches[i].row?.lineDiscount != null && !typed;
    return { was, full: 0, own: keeps ? roundMoney(was + Number(data.discount)) : was };
  });
  const give = giveWay(lines, off, false).map((to, i) => roundMoney(to - lines[i].was));
  if (give.some((g) => g > 0)) {
    for (const [i, m] of matches.entries()) if (give[i] > 0) m.untouched = false;
    editLines = buildEditedLines({ ...plan, give });
  }
  return { matches, editLines };
}

/**
 * SA-1508 A2-N1: an issued save is FIGURE-FREE when nothing a customer is billed changes: no line dropped or added, every
 * line untouched, and discount and shipping equal to the stored row (`editLines` null: the header-only save).
 */
export function isFigureFreeEdit(
  editLines: EditedLine[] | null,
  storedRows: any[],
  invoice: any,
  dto: SentEdit,
): boolean {
  const same = (l: EditedLine[]) => payOutLinesOf(storedRows, l, dto).length === l.length;
  if (editLines && isPaidBackCharge(invoice) && !same(editLines)) return false;
  const discount = intakeMoney(dto.discount, invoice.discount);
  const shipping = intakeMoney(dto.shippingFee, invoice.shippingFee);
  return editLines
    ? orderSyncLines(editLines, storedRows, invoice, discount, shipping) === null
    : roundMoney(discount - Number(invoice.discount ?? 0)) === 0 &&
        roundMoney(shipping - Number(invoice.shippingFee ?? 0)) === 0;
}

/**
 * The totals an items edit writes, from the line data it built: discount and shipping at intake (B1047), an exempt
 * customer's levy zeroed on the snapshots, then the strict sum in the invoice's own discount mode (SA-1141 R6). Mutates
 * `itemsData` only as the save always did (the exempt zeroing).
 */
export function editedItemsTotals(
  itemsData: any[],
  invoice: any,
  dto: { discount?: number | null; shippingFee?: number | null },
  isTaxExempt: boolean,
): { discount: number; shipping: number; subtotal: number; tax: number; total: number } {
  const discount = intakeMoney(dto.discount, invoice.discount);
  const shipping = intakeMoney(dto.shippingFee, invoice.shippingFee);
  zeroExemptCategoryTax(itemsData, isTaxExempt); // exempt: $0 levy on the stored snapshots too
  const { subtotal, tax, total } = sumInvoiceTotalsStrict(itemsData, {
    discount,
    shipping,
    isTaxExempt,
    discountBase: discountModeOf(invoice),
  });
  return { discount, shipping, subtotal, tax, total };
}

interface SentEdit {
  discount?: number | null;
  shippingFee?: number | null;
  items?: ReadonlyArray<{ id?: string | null }>;
}

/**
 * The pay-out lines of an edit: a stored fee line, still with no product. A line sent with no id can claim a stored row by its
 * figures alone (`matchEditLines`), so that one must also read the same.
 */
export const payOutLinesOf = <L extends Pick<EditedLine, "rowId" | "data">>(
  storedRows: any[],
  lines: L[],
  dto: SentEdit,
): L[] =>
  lines.filter(({ rowId, data }) => {
    const row = storedRows.find((r) => r.id === rowId);
    if (!row || data.productId || !isNsfLine(row)) return false;
    return data.description === row.description || !!dto.items?.some((i) => i.id === rowId);
  });

/**
 * W-3415: an invoice that bills paid-out credit is left out of sales, so it only ever holds its pay-out lines (a stored fee
 * line with no product). What an edit adds, and the shipping fee, go on their own invoice (`own` and `goods` are the two
 * halves, `sum` what the staff sees). With no pay-out line left it becomes an ordinary invoice. Null: nothing to split.
 * `lines` null: the header alone was sent.
 */
export function splitPaidBack(
  of: { invoice: any; storedRows: any[]; isTaxExempt: boolean },
  lines: EditedLine[] | null,
  dto: SentEdit,
) {
  const { invoice, storedRows, isTaxExempt } = of;
  if (!isPaidBackCharge(invoice)) return null;
  const all = lines ?? storedRows.map((r) => ({ rowId: r.id, data: { ...r }, untouched: true }));
  const paidOut = payOutLinesOf(storedRows, all, dto);
  const added = all.filter((l) => !paidOut.includes(l));
  const shippingFee = intakeMoney(dto.shippingFee, invoice.shippingFee);
  if (!added.length && !shippingFee) return null;
  const keep = paidOut.map((l) => l.rowId);
  const discount = intakeMoney(dto.discount, invoice.discount);
  // the sum owed and each amount are as stored, so no money moves: judged as before W-3415
  const sameBill = !!lines && !orderSyncLines(lines, storedRows, invoice, discount, shippingFee);
  if (!keep.length) return { keep, sameBill, write: { feeForPaymentId: null } };
  const { createdAt } = stampDiscountMode();
  const half = (part: typeof all, doc: any, off: number, shipping = 0) => {
    const data = part.map((l) => l.data);
    return editedItemsTotals(data, doc, { discount: off, shippingFee: shipping }, isTaxExempt);
  };
  // The discount this save adds goes with the goods, up to their subtotal; what was there stays on the pay-out.
  const stays = Math.min(Number(invoice.discount ?? 0), half(paidOut, invoice, 0).subtotal);
  const extra = Math.max(discount - stays, 0);
  const off = roundMoney(Math.min(half(added, { createdAt }, 0).subtotal, extra));
  const own = half(paidOut, invoice, roundMoney(discount - off));
  const goods = half(added, { createdAt }, off, shippingFee);
  const { subtotal, tax: taxAmount, total } = own;
  return {
    keep,
    sameBill,
    sum: {
      discount,
      shipping: shippingFee,
      subtotal: roundMoney(subtotal + goods.subtotal),
      tax: roundMoney(taxAmount + goods.tax),
      total: roundMoney(total + goods.total),
      cut: undefined,
    },
    own,
    goods: { ...goods, createdAt },
    write: { subtotal, taxAmount, discount: own.discount, shippingFee: 0, total },
  };
}
