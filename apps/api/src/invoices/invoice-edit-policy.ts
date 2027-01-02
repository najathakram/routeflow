import { ConflictException, Logger } from "@nestjs/common";
import { InvoiceStatus, type Prisma } from "@prisma/client";
import type {
  InvoiceEditAction,
  InvoiceEditBlocked,
  InvoiceEditBlockReason,
  InvoiceEditConsentBody,
  InvoiceEditFields,
} from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { mayEditIssuedInvoice, mayEditSaleOnInvoice } from "./issued-edit-permission";
import { CONFIRMED_STATUS } from "./payment-predicates";
import { loadResyncInputs } from "./resync-plan";
import { QTY_EPSILON, shouldSkipInPlaceResync } from "../orders/merge-idempotency";
import { holdsLiveDeliveredLine } from "../orders/delivered-line-lock";
import { savedToDeliverLater } from "../orders/invoice-first-origin";
import { resolvePendingMirror } from "./pending-mirror";
import { sendFieldsFor } from "./invoice-send-state";
import { issuedRecomputeOf } from "./stored-tax-state";
import { configReaderOf } from "./invoice-line-grouping";
import { roundMoney } from "@routeflow/pricing";
import { creditDriftTol, piecesPerQtyOf } from "../credit-notes/line-credit-headroom";
import { isPaidBackCharge, roundQty } from "../common/invoiced-sales";
import { isSaleEdit } from "./invoice-led";
import { issueSaleOffered } from "../orders/invoice-issue-offer";
import { returnedPiecesByProduct } from "../returns/returns-pieces.util";
import { TAKE_BACK_FIRST } from "./written-off-rule";
// discount-source: exempt (its invoice is findOne's read, which selects order.createdAt and estimate.createdAt; a manual invoice only)

/**
 * SA-1508 (A1-6 / A2-6): who may edit an invoice, and what its Edit button does. ONE decision, read by the invoice
 * detail (`editAction` / `editBlocked`, computed for the viewing user) and by the save's gate under the lock
 * (`assertEditableUnderLock`, locked-invoice-edit.ts), so the screen and the PATCH can never disagree.
 *
 * `invoiceEditDecision` is pure: every database read happens in `loadInvoiceEditInputs`, through the tenant-scoped
 * client or the tenant transaction (never the base client), and only AFTER the admin check, so a non-admin never
 * reaches the loader (A2 private nit 2).
 *
 * Precedence, first hit wins (A2-6):
 *  - non-admin: VOID, WRITTEN_OFF, NOT_ADMIN. Nothing else is judged.
 *  - admin: VOID, WRITTEN_OFF, ORDER_LINKED / PART_OF_ORDER, ISSUE_DATE, DEPOSIT; then, on a MONEY edit only:
 *    FILED, PENDING_PAYMENT (only a total below all live payments), PAID, CREDIT, UNIT_LINE, TOTAL_NOT_FROM_LINES, ZERO_TOTAL.
 * A DRAFT is judged by today's rule (an order's pending mirror edits on the order), unchanged.
 *
 * IF-2a (PR 12): with the tenant switch `invoices.correctIssued` on (the default; a tenant opts out with "false"), PARTIAL and PAID are editable in place, a confirmed
 * payment no longer refuses by itself, and CREDIT is judged per cited line (quantity, money and product) instead of
 * "any credit". Off, every answer is today's.
 */

const correctIssuedLogger = new Logger("InvoiceCorrectIssued");

/**
 * IF-2a: the tenant switch. Absent or "true" is on (owner, 2026-12-05). Trimmed and lower-cased, "false" opts out, and
 * any other stored value is off too (fail closed, one warn naming the tenant and the raw value).
 */
export const CORRECT_ISSUED_KEY = "invoices.correctIssued";

/** Read the switch through the tenant-scoped client or the tenant transaction (never the base client). */
export async function readCorrectIssued(
  db: { systemConfig: { findFirst(args: any): Promise<{ value: string } | null> } },
  tenantId?: string | null,
): Promise<boolean> {
  const raw = await configReaderOf(db, tenantId).get(CORRECT_ISSUED_KEY);
  if (raw === null) return true;
  const value = raw.trim().toLowerCase();
  if (value === "true") return true;
  // Fail closed: "false" is the opt-out, and any other stored value ("0", "", "off", garbage) reads as off too.
  if (value !== "false")
    correctIssuedLogger.warn(
      `invoices.correctIssued has an unrecognised value; reading it as off (tenantId=${tenantId}, value=${JSON.stringify(raw)})`,
    );
  return false;
}

/**
 * IF-2a: the switch changes a decision only for a PARTIAL or PAID invoice, or a money edit judged on a confirmed
 * payment or a credit. Anywhere else it is not read, so an unpaid, uncredited invoice reads exactly what it read before.
 */
export function correctIssuedMatters(
  status: string,
  i: Pick<InvoiceEditInputs, "payments" | "creditAgainst">,
): boolean {
  return (
    PAID_STATUSES.includes(status) || (i.payments?.confirmed ?? 0) > 0 || i.creditAgainst === true
  );
}

/** What a save changes. `undefined` (the detail read) is judged as the edit screen's money edit. */
export interface InvoiceEditChange {
  /** True when the save can move money: a line, a figure, or a stored total that no line explains. */
  money: boolean;
  issueDateChanged?: boolean;
  depositChanged?: boolean;
  /** The total the save would write (ZERO_TOTAL judges it on a money edit). */
  newTotal?: number;
  /**
   * IF-2a: per STORED line id the save LOWERS, drops or re-products (`cutsOf`, so a raise never meets the credit floor),
   * what it would write (a removed line is `{ qty: 0, subtotal: 0 }`). The subtotal is the planner's
   * `computeLineSubtotal` figure, rounded; `productChanged` is the matcher's flag.
   */
  lineChanges?: Record<
    string,
    { qty: number; subtotal: number; productChanged?: boolean; unitChanged?: boolean }
  >;
  /** W-2601: the save writes a lower total than the invoice holds (a discount or fee change lowers no line). */
  lowersTotal?: boolean;
  /** W-3638: the new total is below all live payments, confirmed and waiting (a waiting one could never be confirmed). */
  belowLivePayments?: boolean;
  /** W-2635: the projected total is lower, whatever caused it; only the credited-total floor reads it. */
  totalFalls?: boolean;
}

export interface InvoiceEditInputs {
  /**
   * Who may edit: `mayEditIssuedInvoice(prisma, actor, tenantId)` (IF-2c; a tenant admin, or a Finance operator when
   * the tenant allows it), computed by the caller BEFORE any read. The name is kept from SA-1508.
   */
  admin: boolean;
  status: string;
  orderId?: string | null;
  orderNumber?: string | null;
  /**
   * IF-1S PR 3: the invoice is an invoice-led sale's, and the save goes through the sale translator (one order edit,
   * `invoices/correction/`). VOID, WRITTEN_OFF and NOT_ADMIN still refuse; ORDER_LINKED does not. B1593 (R3): the sale
   * profile judges status (with `correctIssued`), PAID, FILED and ZERO_TOTAL; set by the translator, the write seam
   * (`SaleRevision.assertEditable`, under the lock) and the detail read (`isSaleEdit`).
   */
  saleEdit?: boolean;
  /** DRAFT only: the order's pending mirror (an order-linked DRAFT that edits on the order). */
  pendingMirror?: boolean;
  /** Order-linked issued invoice: does an order edit provably reach it? REOPENED (W-1761): paid, then the order was reopened.
   *   Set by `loadInvoiceEditInputs`. */
  orderReach?: "REACHES" | "PART" | "REOPENED";
  /** Live (non-VOID) payment rows on the invoice, and how many of them are confirmed. */
  payments?: { live: number; confirmed: number };
  /** A live credit note, or a return that cites one of its lines, against the invoice. */
  creditAgainst?: boolean;
  /** A line sold by a unit (units_v1): a money edit is refused until PR-8. */
  hasUnitLine?: boolean;
  /** Set by the save's gate: the filing-lock verdict (the detail read leaves it out; it refuses at save time). */
  filedBlocked?: boolean;
  /** Set by the consent step (commit 6): the stored total is not what the lines sum to. */
  totalNotFromLines?: boolean;
  /** IF-2a: the tenant switch `invoices.correctIssued` (absent = on). */
  correctIssued?: boolean;
  /**
   * IF-2a: per invoice line, the quantity credited plus returned (in the line's own unit, 3 places), the money credited by
   * live credit notes, and how many credit items make up that money (for the headroom's drift allowance).
   */
  creditByLine?: Record<string, { qty: number; amount: number; items?: number }>;
  /** IF-2a: a live credit memo with an item that cites no line, or with no items (W-2601: nothing may go down). */
  uncitedCredit?: boolean;
  /** W-2635: everything credited on the invoice, tax included (`creditByLineOf`). */
  creditedSum?: number;
}

export interface InvoiceEditDecision {
  action: InvoiceEditAction | null;
  blocked: InvoiceEditBlocked | null;
}

/** The statuses an issued invoice can be edited in (SA-1508 section 7); IF-2a adds PARTIAL and PAID with the switch on. */
export const EDITABLE_ISSUED_STATUSES: readonly string[] = [
  InvoiceStatus.SENT,
  InvoiceStatus.VIEWED,
  InvoiceStatus.OVERDUE,
];

const refuse = (
  reason: InvoiceEditBlockReason,
  i: Pick<InvoiceEditInputs, "orderId" | "orderNumber">,
  withOrder = false,
  extra: Pick<InvoiceEditBlocked, "creditedTotal"> = {},
): InvoiceEditDecision => ({
  action: null,
  blocked: {
    reason,
    ...extra,
    ...(withOrder && i.orderId ? { orderId: i.orderId, orderNumber: i.orderNumber ?? null } : {}),
  },
});

export function invoiceEditDecision(
  i: InvoiceEditInputs,
  change?: InvoiceEditChange,
): InvoiceEditDecision {
  if (i.status === InvoiceStatus.DRAFT) {
    // B1536: a draft save's `lineChanges` are its cuts only (`cutsOf`); the detail read (none) is EDIT as before
    const hit = creditRefusalOf(i, change, true);
    if (hit) return refuse("CREDIT", i, false, creditedOf(hit));
    return { action: i.orderId && i.pendingMirror ? "EDIT_ORDER" : "EDIT", blocked: null };
  }
  if (i.status === InvoiceStatus.VOID) return refuse("VOID", i);
  if (i.status === InvoiceStatus.WRITTEN_OFF) return refuse("WRITTEN_OFF", i);
  if (!i.admin) return refuse("NOT_ADMIN", i, true);

  // B1593 (R3): a sale edit is judged on the sale profile below, at the write seam under the lock (sale-revision.ts)
  const sale = i.saleEdit === true;
  if (i.orderId && !sale) {
    if (i.orderReach === "PART") return refuse("PART_OF_ORDER", i, true);
    if (i.orderReach === "REOPENED") return refuse("ORDER_REOPENED_AFTER_PAYMENT", i, true);
    return {
      action: "EDIT_ORDER",
      blocked: { reason: "ORDER_LINKED", orderId: i.orderId, orderNumber: i.orderNumber ?? null },
    };
  }
  if (change?.issueDateChanged) return refuse("ISSUE_DATE", i);
  if (change?.depositChanged) return refuse("DEPOSIT", i);

  const money = change?.money ?? true;
  const on = i.correctIssued === true;
  // Off: the in-place edit is for an invoice nobody has paid. On (IF-2a): PARTIAL and PAID too. A sale's door check
  // before the engine (`money: false`, no switch read) judges only who may; its status is judged at the write seam.
  if (
    (money || !sale) &&
    !EDITABLE_ISSUED_STATUSES.includes(i.status) &&
    !(on && PAID_STATUSES.includes(i.status))
  )
    return refuse("PAID", i);
  if (money) {
    if (i.filedBlocked) return refuse("FILED", i);
    const live = i.payments?.live ?? 0;
    const confirmed = i.payments?.confirmed ?? 0;
    // B1593 R1: a sale's in-flight check is the overpay judge's (edit-overpay-judge.ts counts it against a cut)
    if (!sale && live > confirmed && change?.belowLivePayments) return refuse("PENDING_PAYMENT", i);
    if (!on && confirmed > 0) return refuse("PAID", i);
    // B1593 R2: a sale's credit is the engine's floor (edit-overpay-judge.ts assertNoCutBelowCredit, under the lock)
    // W-2579: the invoice door is staff only
    const credit = on ? creditRefusalOf(i, change, true) : i.creditAgainst;
    if (!sale && credit)
      return refuse("CREDIT", i, false, credit === true ? {} : creditedOf(credit));
    // B1593: a sale's unit line is the translator's (assertCarriable) and the unit-aware order engine's
    if (!sale && i.hasUnitLine) return refuse("UNIT_LINE", i);
    // B1593: the restatement rebuilds a sale from its lines; a line it cannot place is ORDER_INVOICES_NEED_REVIEW
    if (!sale && i.totalNotFromLines) return refuse("TOTAL_NOT_FROM_LINES", i);
    if (change?.newTotal !== undefined && change.newTotal <= 0) return refuse("ZERO_TOTAL", i);
  }
  return { action: "EDIT", blocked: null };
}

const creditedOf = (hit: NonNullable<ReturnType<typeof creditRefusalOf>>) =>
  "belowCredited" in hit ? { creditedTotal: hit.belowCredited } : {};

const PAID_STATUSES: readonly string[] = [InvoiceStatus.PARTIAL, InvoiceStatus.PAID];

/**
 * IF-2a: does a save cut into what a credit memo or a return already took? `lineChanges` are the save's cuts only
 * (`cutsOf`). A cited line refuses when its product or unit changes; on a STAFF edit it may not go down at all
 * (W-2579: the same units would come off twice); on a driver's or buyer's when its new quantity is below credited plus
 * returned, or its new subtotal below the money credited. A memo citing no line refuses any save that lowers
 * something (W-2601). A lower total (`lowersTotal` or `totalFalls`, with `newTotal`) may not fall below everything
 * credited on the invoice, tax included (W-2635). Other lines, raises and notes pass. B1595: says which line, and why.
 */
/** A credited quantity is Decimal(10,3); this is the credit headroom's own quantity allowance (line-credit-headroom.ts EPS). */
const QTY_EPS = 0.001;

export function creditRefusalOf(
  i: Pick<InvoiceEditInputs, "creditByLine" | "uncitedCredit" | "creditedSum">,
  change: InvoiceEditChange | undefined,
  staffEdit: boolean,
):
  | { lineId: string; by: "product" | "unit" | "qty" | "money" | "lowered" }
  | { uncited: true }
  | { belowCredited: number }
  | null {
  const changes = change?.lineChanges ?? {};
  if (i.uncitedCredit && (change?.lowersTotal || Object.keys(changes).length))
    return { uncited: true };
  for (const [lineId, credited] of Object.entries(i.creditByLine ?? {})) {
    const next = changes[lineId];
    if (!next) continue;
    if (next.productChanged) return { lineId, by: "product" };
    // B1595 M2 (R-1781): a credit item's qty sits on its line's own axis, so a unit or pack change on a cited line is refused, never converted
    if (next.unitChanged) return { lineId, by: "unit" };
    if (staffEdit) return { lineId, by: "lowered" }; // before the floors: staff are never told a floor that isn't theirs
    if (next.qty < credited.qty - QTY_EPS) return { lineId, by: "qty" };
    // The credit-note headroom lets a line's credits exceed its subtotal by its drift allowance (SA-1054 A-3): same here.
    if (
      roundMoney(credited.amount) >
      roundMoney(next.subtotal) + creditDriftTol(credited.items ?? 0)
    )
      return { lineId, by: "money" };
  }
  // W-2635: a discount, a fee or another line may not leave the total below what was already credited
  const taken = Object.values(i.creditByLine ?? {});
  const sum = i.creditedSum ?? 0;
  const tol = creditDriftTol(taken.reduce((n, c) => n + (c.items ?? 0), 0)); // the line check's allowance
  if (
    (change?.lowersTotal || change?.totalFalls) &&
    change.newTotal !== undefined &&
    sum > roundMoney(change.newTotal) + tol
  )
    return { belowCredited: sum };
  return null;
}

/** B1595 (decision R2): only the lines a change lowers, drops or re-products, so an increase never meets the floor. */
export function cutsOf(
  stored: ReadonlyArray<{ id: string; qty?: unknown; subtotal?: unknown }>,
  changes: NonNullable<InvoiceEditChange["lineChanges"]>,
): NonNullable<InvoiceEditChange["lineChanges"]> {
  const out: NonNullable<InvoiceEditChange["lineChanges"]> = {};
  for (const s of stored) {
    const n = changes[s.id];
    if (!n) continue;
    const lower =
      n.qty < Number(s.qty ?? 0) - QTY_EPS ||
      roundMoney(n.subtotal) < roundMoney(Number(s.subtotal ?? 0));
    if (lower || n.productChanged || n.unitChanged) out[s.id] = n;
  }
  return out;
}

/** Plain server-side words for the 409 body (the clients render their own fixed copy from `reason`). */
export const INVOICE_EDIT_REFUSAL_MESSAGES: Record<InvoiceEditBlockReason, string> = {
  ORDER_LINKED: "This invoice comes from an order. Change the order and the invoice updates.",
  PART_OF_ORDER:
    "This invoice covers only part of its order, so changing the order won't update it. Void it and make a new one, or add a credit memo.",
  ORDER_REOPENED_AFTER_PAYMENT:
    "This order was reopened after this invoice was paid, so changing the order won't update it. Deliver the order again, or add a credit memo.",
  NOT_ADMIN: "Only an admin can change an invoice that was already issued.",
  PENDING_PAYMENT:
    "A payment on this invoice is waiting to be confirmed. Confirm or remove it first, then edit.",
  PAID: "This invoice already has a payment, so it can't be changed yet. Make a credit memo instead.",
  CREDIT: "A credit memo or return on this invoice doesn't allow this change.",
  VOID: "This invoice is void. Unvoid it first, then edit it.",
  WRITTEN_OFF: `This invoice was written off, so it can't be changed. ${TAKE_BACK_FIRST}`,
  FILED: "This invoice sits in a tax month that was already filed.",
  ISSUE_DATE: "The invoice date can't be changed on an issued invoice yet.",
  DEPOSIT:
    "The deposit terms stay as issued. Make a credit memo or a new invoice to change what is owed.",
  ZERO_TOTAL: "An issued invoice can't go to zero. Void it or add a credit memo.",
  UNIT_LINE: "An issued invoice with a line sold by a unit can't change its lines yet.",
  TOTAL_NOT_FROM_LINES: "This invoice's total is not what its lines add up to.",
};

/** W-2635: the server's words for a total below what was credited; the sum is also a field for the client's copy. */
export const belowCreditedMessage = (total: number) =>
  `This invoice can't go below the $${roundMoney(total).toFixed(2)} already credited on it.`;
const DRAFT_CREDIT_MESSAGE =
  "A credit memo or return already covers this draft invoice, so these amounts can't go lower. Void the credit memo or cancel the return first, or leave the amounts as they are.";

/**
 * The 409 of a refused issued edit: `code` INVOICE_EDIT_REFUSED, `reason` for the client's own copy, plain `message`.
 * Lives with its messages in this writer-free module so the IF-2p preview can give the save's own refusal
 * (`locked-invoice-edit.ts` re-exports it for its callers).
 */
export function invoiceEditRefusal(
  b: InvoiceEditBlocked,
  consent?: InvoiceEditConsentBody | null,
): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.INVOICE_EDIT_REFUSED,
    reason: b.reason,
    message:
      b.creditedTotal !== undefined
        ? belowCreditedMessage(b.creditedTotal)
        : b.draft
          ? DRAFT_CREDIT_MESSAGE
          : INVOICE_EDIT_REFUSAL_MESSAGES[b.reason],
    ...(b.creditedTotal !== undefined ? { creditedTotal: b.creditedTotal } : {}),
    ...(b.draft ? { draft: true } : {}),
    ...(b.orderId ? { orderId: b.orderId, orderNumber: b.orderNumber ?? null } : {}),
    ...(consent ?? {}),
  });
}

type InvoiceForInputs = {
  id: string;
  feeForPaymentId?: string | null;
  customerId: string;
  orderId?: string | null;
  items?: ReadonlyArray<{ id: string; unitLabel?: string | null }>;
};

/**
 * The payment counts the decision reads, from the invoice's payment rows. The invoice door and the sale seam
 * (`SaleRevision.assertEditable`) both use this one predicate.
 */
export function paymentCountsOf(rows: ReadonlyArray<{ status?: unknown }>): {
  live: number;
  confirmed: number;
} {
  // scan-ok: draft-payment-not-void — existence counts on payment rows, not a money sum: a pending row blocks too.
  const live = rows.filter((p) => p.status !== "VOID");
  return { live: live.length, confirmed: live.filter((p) => p.status === CONFIRMED_STATUS).length };
}

/** What a live credit memo and a live return are, for every read of what was already credited. */
const LIVE_NOTE = { status: { not: "VOID" } } as const;
const LIVE_RETURN: Prisma.ReturnWhereInput = { status: { notIn: ["REJECTED", "CANCELLED"] } };

/**
 * Every read the decision needs, through `db` = the tenant-scoped client or the tenant transaction (never the base
 * client). The caller has already passed the admin check. `preloaded.payments` is the lock's own read, reused so a
 * save judges the rows it holds under the lock.
 */
export async function loadInvoiceEditInputs(
  db: any,
  inv: InvoiceForInputs,
  preloaded?: { payments?: ReadonlyArray<{ status?: unknown }> },
): Promise<
  Required<Pick<InvoiceEditInputs, "payments" | "creditAgainst" | "hasUnitLine">> &
    Pick<InvoiceEditInputs, "orderReach" | "orderNumber">
> {
  const rows: ReadonlyArray<{ status?: unknown }> =
    preloaded?.payments ??
    (await db.invoicePayment.findMany({ where: { invoiceId: inv.id }, select: { status: true } }));
  const payments = paymentCountsOf(rows);

  const lineIds = (inv.items ?? []).map((l) => l.id);
  const creditNotes: number = await db.creditNote.count({
    where: { invoiceId: inv.id, ...LIVE_NOTE },
  });
  const returned: number = lineIds.length
    ? await db.returnItem.count({
        where: {
          sourceInvoiceItemId: { in: lineIds },
          return: LIVE_RETURN,
        },
      })
    : 0;

  let orderReach: "REACHES" | "PART" | "REOPENED" | undefined;
  let orderNumber: string | null | undefined;
  if (inv.orderId) {
    const order = await db.order.findUnique({
      // discount-source: exempt (reads orderNumber and deliveredAt only; no mode)
      where: { id: inv.orderId },
      select: { orderNumber: true, deliveredAt: true, status: true },
    });
    orderNumber = order?.orderNumber ?? null;
    orderReach = await orderReachOf(
      db,
      inv.orderId,
      !!order?.deliveredAt,
      payments.live,
      order?.status,
    );
  }

  return {
    // W-3415: a payment still to clear stops no save here; what is over the invoice when it clears becomes credit
    payments: isPaidBackCharge(inv) ? { ...payments, live: payments.confirmed } : payments,
    creditAgainst: creditNotes + returned > 0,
    hasUnitLine: (inv.items ?? []).some((l) => !!(l.unitLabel ?? "").trim()),
    orderReach,
    orderNumber,
  };
}

/**
 * W-2582: what this invoice's own live credit memos add up to. A memo of an amount names the invoice. A memo by product
 * names none: it hangs on an INLINE return whose items name this invoice's lines (or its order and no line). A sibling
 * invoice's lines don't count. One query over the notes, so a memo both ways round counts once.
 */
export async function creditedOnInvoice(
  db: any,
  invoiceId: string,
  orderId: string,
  lineIds: string[],
): Promise<number> {
  const returns: Array<{ creditNoteId: string }> = await db.return.findMany({
    where: {
      ...LIVE_RETURN,
      kind: "INLINE",
      creditNoteId: { not: null },
      items: {
        some: {
          OR: [
            { sourceInvoiceItemId: { in: lineIds } },
            { sourceInvoiceItemId: null, sourceOrderId: orderId },
          ],
        },
      },
    },
    select: { creditNoteId: true },
  });
  const notes: Array<{ amount: unknown }> = await db.creditNote.findMany({
    where: {
      ...LIVE_NOTE,
      OR: [{ invoiceId }, { id: { in: returns.map((r) => r.creditNoteId) } }],
    },
    select: { amount: true },
  });
  return roundMoney(notes.reduce((sum, n) => sum + Number(n.amount), 0));
}

type TaxedRow = { subtotal?: unknown; taxAmount?: unknown; categoryTax?: unknown };
type FrozenReturn = {
  creditSubtotal?: unknown;
  creditTax?: unknown;
  creditCategoryTax?: unknown;
  items?: TaxedRow[];
};
const withTax = (r: TaxedRow) =>
  Number(r.subtotal ?? 0) + Number(r.taxAmount ?? 0) + Number(r.categoryTax ?? 0);
/** A hold approved for less re-froze the return's own split, not its rows (SA-980): the share of them it credited. */
function approvedShare(r: FrozenReturn | null | undefined): number {
  const all = (r?.items ?? []).reduce((n, i) => n + withTax(i), 0);
  if (r?.creditSubtotal == null || !(all > 0)) return 1;
  const kept = withTax({
    subtotal: r.creditSubtotal,
    taxAmount: r.creditTax,
    categoryTax: r.creditCategoryTax,
  });
  return Math.min(1, kept / all);
}

/**
 * IF-2a: what live credit notes and returns already took from each line. `qty` is the credited quantity plus the
 * returned quantity (a return not REJECTED or CANCELLED); `amount` is the money credited: note items plus the
 * returned items' `subtotal` (W-2601). Only an inline return's items name a line, and its note names no invoice and
 * has no items (a return-backed note can't be reissued), so no money is in both. A return counts in pieces, so
 * it is put in the line's own unit with the headroom's `piecesPerQtyOf`; sums are kept to 3 places. A live credit note
 * with an item that cites no line of this invoice, or with no items at all, is `uncitedCredit`.
 */
export async function creditByLineOf(
  db: any,
  invoiceId: string,
  lineIds: string[],
): Promise<Pick<InvoiceEditInputs, "creditByLine" | "uncitedCredit" | "creditedSum">> {
  const notes: Array<{
    amount?: unknown;
    items: Array<{ invoiceItemId: string | null; qty: unknown; amount: unknown }>;
  }> = await db.creditNote.findMany({
    where: { invoiceId, ...LIVE_NOTE },
    select: { amount: true, items: { select: { invoiceItemId: true, qty: true, amount: true } } },
  });
  const returns: Array<{
    sourceInvoiceItemId: string | null;
    qty: unknown;
    subtotal?: unknown;
    taxAmount?: unknown;
    categoryTax?: unknown;
    return?: FrozenReturn | null;
  }> = lineIds.length
    ? await db.returnItem.findMany({
        where: {
          sourceInvoiceItemId: { in: lineIds },
          return: LIVE_RETURN,
        },
        select: {
          sourceInvoiceItemId: true,
          qty: true,
          subtotal: true,
          taxAmount: true,
          categoryTax: true,
          return: {
            select: {
              creditSubtotal: true,
              creditTax: true,
              creditCategoryTax: true,
              items: { select: { subtotal: true, taxAmount: true, categoryTax: true } },
            },
          },
        },
      })
    : [];
  const lines: Array<{
    id: string;
    qty: unknown;
    boxes: number | null;
    pieces: number | null;
    unitsPerBox: number | null;
    product: { unitsPerBox: number | null } | null;
  }> = returns.length
    ? await db.invoiceItem.findMany({
        where: { id: { in: lineIds } },
        select: {
          id: true,
          qty: true,
          boxes: true,
          pieces: true,
          unitsPerBox: true,
          product: { select: { unitsPerBox: true } },
        },
      })
    : [];
  const perQty = new Map(lines.map((l) => [l.id, piecesPerQtyOf(l)]));
  const onInvoice = new Set(lineIds);
  const creditByLine: Record<string, { qty: number; amount: number; items: number }> = {};
  const at = (id: string) => (creditByLine[id] ??= { qty: 0, amount: 0, items: 0 });
  let uncitedCredit = false;
  for (const note of notes) {
    if (note.items.length === 0) uncitedCredit = true;
    for (const item of note.items) {
      if (!item.invoiceItemId || !onInvoice.has(item.invoiceItemId)) {
        uncitedCredit = true;
        continue;
      }
      const line = at(item.invoiceItemId);
      line.qty = roundQty(line.qty + Number(item.qty));
      line.amount = roundMoney(line.amount + Number(item.amount));
      line.items += 1;
    }
  }
  for (const r of returns) {
    if (!r.sourceInvoiceItemId) continue;
    const line = at(r.sourceInvoiceItemId);
    line.qty = roundQty(line.qty + Number(r.qty) / (perQty.get(r.sourceInvoiceItemId) ?? 1));
    line.amount = roundMoney(line.amount + Number(r.subtotal ?? 0));
  }
  // W-2635: the total's floor, tax included: each memo naming the invoice, and each return line of it (no money is in both)
  const creditedSum = roundMoney(
    notes.reduce((n, c) => n + Number(c.amount ?? 0), 0) +
      returns.reduce((n, r) => n + withTax(r) * approvedShare(r.return), 0),
  );
  return { creditByLine, uncitedCredit, creditedSum };
}

/** W-3138: the lines something was credited or returned on, a line's own or its sale's return of that product. */
export async function creditedLineIdsOf(
  db: any,
  inv: {
    id: string;
    orderId?: string | null;
    items?: ReadonlyArray<{ id: string; productId?: string | null }>;
  },
): Promise<string[]> {
  const lines = (inv.items ?? []).filter((l) => l.productId);
  if (lines.length === 0) return [];
  const { creditByLine = {} } = await creditByLineOf(
    db,
    inv.id,
    lines.map((l) => l.id),
  );
  // which products only: no pack is needed, so none is loaded
  const returned = inv.orderId ? await returnedPiecesByProduct(db, inv.orderId, new Map()) : {};
  return lines
    .filter((l) => creditByLine[l.id] || (l.productId && returned[l.productId]))
    .map((l) => l.id);
}

/** W-3138: `creditedLineIdsOf` for an order's own lines, over every invoice that bills them. */
export async function creditedOrderLineIdsOf(
  db: any,
  order: { id: string; lineItems?: ReadonlyArray<{ id: string; productId?: string | null }> },
): Promise<string[]> {
  const lines = (order.lineItems ?? []).filter((l) => l.productId);
  if (lines.length === 0) return [];
  const billed: Array<{
    id: string;
    invoiceId: string;
    orderItemId: string | null;
    productId: string | null;
  }> = await db.invoiceItem.findMany({
    where: {
      OR: [
        { orderItemId: { in: lines.map((l) => l.id) } },
        { orderItemId: null, invoice: { orderId: order.id } }, // an old row names no line: by its product
      ],
    },
    select: { id: true, invoiceId: true, orderItemId: true, productId: true },
  });
  const credited: typeof billed = [];
  for (const invoiceId of new Set(billed.map((b) => b.invoiceId))) {
    const rows = billed.filter((b) => b.invoiceId === invoiceId);
    const ids = rows.map((b) => b.id);
    const { creditByLine = {} } = await creditByLineOf(db, invoiceId, ids);
    credited.push(...rows.filter((b) => creditByLine[b.id]));
  }
  const returned = await returnedPiecesByProduct(db, order.id, new Map());
  return lines
    .filter(
      (l) =>
        (l.productId && returned[l.productId]) ||
        credited.some((b) =>
          b.orderItemId ? b.orderItemId === l.id : b.productId && b.productId === l.productId,
        ),
    )
    .map((l) => l.id);
}

/**
 * W-1761: "this order was delivered in full, then reopened" (the Reopen Order action, DELIVERED to CONFIRMED, and a
 * later CONFIRMED to PENDING). The reopen clears only deliveredAt and keeps the delivered stamps
 * (delivered-stamp.ts:23-24) and writes no row of its own, so the stamp is the signal: the order is back at CONFIRMED or
 * PENDING (a PARTIALLY_DELIVERED order is not a reopen: the office may strike off or cut its undelivered rest,
 * delivered-line-lock.ts:18-33), at least one live line shows delivered goods (`holdsLiveDeliveredLine`), and every
 * counted line (qty above the epsilon, not cancelled) is still delivered in full. Known gap: a stop reopen recomputes
 * deliveredQty from the route rows, so that order reads PART as before.
 */
export function wasReopenedAfterDelivery(
  orderStatus: string | undefined,
  lines: ReadonlyArray<{ qty?: unknown; deliveredQty?: unknown; status?: unknown }>,
): boolean {
  if (orderStatus !== "CONFIRMED" && orderStatus !== "PENDING") return false;
  const counted = lines.filter((l) => l.status !== "CANCELLED" && Number(l.qty ?? 0) > QTY_EPSILON);
  return (
    counted.length > 0 &&
    holdsLiveDeliveredLine(lines) &&
    counted.every((l) => Number(l.deliveredQty ?? 0) >= Number(l.qty ?? 0) - QTY_EPSILON)
  );
}

/**
 * SA-1508 section 6: an order edit provably reaches this invoice when, after delivery, the partition of the order's
 * lines to its invoices is clean and the order is fully invoiced (the R1 in-place restatement); before delivery, when
 * the invoice carries no live payment row (the B1372 revert set and the deposit lockstep). Otherwise it does not.
 */
async function orderReachOf(
  db: any,
  orderId: string,
  delivered: boolean,
  livePayments: number,
  orderStatus?: string,
): Promise<"REACHES" | "PART" | "REOPENED"> {
  if (!delivered) {
    if (livePayments === 0) return "REACHES";
    const lines: Array<{ qty: unknown; deliveredQty: unknown; status?: unknown }> =
      await db.orderItem.findMany({
        where: { orderId },
        select: { qty: true, deliveredQty: true, status: true },
      });
    const reopened = wasReopenedAfterDelivery(orderStatus, lines);
    return reopened ? "REOPENED" : "PART";
  }
  const plan = await loadResyncInputs(db, orderId);
  return plan && !shouldSkipInPlaceResync(plan.order.lineItems) ? "REACHES" : "PART";
}

/**
 * The staff-only fields of the invoice detail: the send state (#2088) and, for SA-1508, the two edit fields for the
 * viewing user. The who-may-edit check (`mayEditIssuedInvoice`, IF-2c) runs first, before any invoice read: with no
 * tenant context (or a caller it refuses) the loader is never called, and a DRAFT reads nothing either.
 */
export async function invoiceStaffDetailFields(
  prisma: { forTenant(): any; getTenantId(): string | null | undefined },
  featureConfig: any,
  actor: JwtPayload | undefined,
  inv: InvoiceForInputs & {
    status: InvoiceStatus;
    sentAt: Date | null;
    deliveryBatchId: string | null;
    taxAmount?: unknown; // the verified-rate read (restampRate) judges the stored figures
    subtotal?: unknown;
    discount?: unknown;
    shippingFee?: unknown;
    total?: unknown;
    order?: { orderNumber?: string | null; status?: unknown; fulfillPath?: unknown } | null;
  },
): Promise<Awaited<ReturnType<typeof sendFieldsFor>> & InvoiceEditFields> {
  const send = await sendFieldsFor(
    prisma,
    featureConfig,
    { ...inv, orderId: inv.orderId ?? null },
    inv.order,
  );
  // IF-2c: the same predicate the save asks, so the Edit button and the PATCH agree (a DRAFT never asks).
  const admin =
    inv.status !== InvoiceStatus.DRAFT &&
    (await mayEditIssuedInvoice(prisma, actor, prisma.getTenantId()));
  const read: Partial<Awaited<ReturnType<typeof loadInvoiceEditInputs>>> =
    admin && inv.status !== InvoiceStatus.DRAFT
      ? await loadInvoiceEditInputs(prisma.forTenant(), inv)
      : {};
  // B1593 (P2): the translator's own test, so a sale invoice's Edit button answers what its PATCH answers (no lock)
  const mayEdit = () => mayEditSaleOnInvoice(prisma, actor, prisma.getTenantId(), inv);
  const saleEdit = admin && (await isSaleEdit(featureConfig, prisma.getTenantId(), inv, mayEdit));
  // IF-2a: the switch, so the Edit button agrees with the save (which re-reads it under the lock); read only where it
  // can change the decision, and the per-line credit only when there is credit to judge (a sale's is the engine's).
  const correctIssued =
    admin &&
    inv.status !== InvoiceStatus.DRAFT &&
    (!inv.orderId || saleEdit) &&
    correctIssuedMatters(inv.status, read) &&
    (await readCorrectIssued(prisma.forTenant(), prisma.getTenantId()));
  const perLine =
    correctIssued && read.creditAgainst && !saleEdit
      ? await creditByLineOf(
          prisma.forTenant(),
          inv.id,
          (inv.items ?? []).map((l) => l.id),
        )
      : {};
  const d = invoiceEditDecision({
    admin,
    status: inv.status,
    orderId: inv.orderId ?? null,
    orderNumber: read.orderNumber ?? inv.order?.orderNumber ?? null,
    pendingMirror: await resolvePendingMirror(
      featureConfig,
      prisma.getTenantId(),
      inv as any,
      inv.order as any,
    ),
    ...read,
    ...perLine,
    correctIssued,
    saleEdit,
  });
  // A3-M1: the rate the screen shows and sends on a stored-rate-0 goods line; the lock reads the same value.
  const rate =
    admin && inv.status !== InvoiceStatus.DRAFT && !inv.orderId
      ? await issuedRecomputeOf(
          prisma.forTenant(),
          inv as any,
          (inv.items ?? []) as any[],
          !!(
            await prisma.forTenant().customer.findFirst({
              where: { id: inv.customerId },
              select: { isTaxExempt: true },
            })
          )?.isTaxExempt,
        )
      : null;
  // IF-2.13: the switch itself, so the web can open the issued editor only where the save agrees.
  const issuedEditOn =
    inv.status !== InvoiceStatus.DRAFT &&
    !!prisma.getTenantId() &&
    (correctIssued || (await readCorrectIssued(prisma.forTenant(), prisma.getTenantId())));
  // IF-1S.5 PR 5b: the void sale's own acceptance (`voidSaleAccepts`, the very code the route runs before any lock), so the
  // menu item shows where the route would take the invoice. Not admin-gated here: the route is FINANCE's. Loaded lazily:
  // void-sale.ts imports InvoicesService, which imports this file. It reads the switch for every issued invoice with an order.
  const tenantId = prisma.getTenantId();
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy: a top-level import is a load cycle
  const voids = require("./correction/void-sale") as typeof import("./correction/void-sale");
  const out =
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy, for the same cycle
    require("./correction/goods-still-out") as typeof import("./correction/goods-still-out");
  const voidSaleOffered =
    !!tenantId && voids.voidSaleAccepts(featureConfig, tenantId, prisma.forTenant(), inv);
  const deliverLater =
    !!tenantId &&
    inv.status === InvoiceStatus.DRAFT &&
    !!inv.orderId &&
    (await savedToDeliverLater(prisma.forTenant(), { id: inv.orderId }));
  return {
    ...send,
    issuedEditOn,
    addressesEditable: inv.status === InvoiceStatus.DRAFT || admin, // W-3703: what saveInvoiceAddresses asks
    voidSaleOffered: await voidSaleOffered,
    issueSaleOffered: await issueSaleOffered({ prisma, featureConfig }, actor, inv),
    deliverLater,
    voidCancelsSale:
      deliverLater && (await voids.voidCancelsSale({ prisma, featureConfig } as any, inv)),
    goodsStillOut: tenantId ? await out.goodsStillOut(prisma.forTenant(), inv) : null,
    editAction: d.action,
    editBlocked: d.blocked,
    restampRate: rate?.restampRate ?? null,
  };
}
