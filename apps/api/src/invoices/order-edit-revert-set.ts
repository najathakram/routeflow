import { BadRequestException, ConflictException } from "@nestjs/common";
import { SETTLE_ADJUSTED_PAYMENT_WHERE } from "./settle-adjusted-payment";
import { InvoiceStatus, UserRole } from "@prisma/client";
import { keptDiscounts, remainingCapacity, roundMoney } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { lockRowsNoWait } from "../common/db-locks";
import type { UpdateOrderItemsDto } from "../orders/dto/update-order-items.dto";
import { carrierEditGuard, resyncsInPlace, type CarrierOrder } from "../orders/order-carrier-guard";
import {
  entryTouchesLine,
  holdsLiveDeliveredLine,
  type DeliveredLockEntry,
  type DeliveredLockLine,
} from "../orders/delivered-line-lock";
import { TAKE_BACK_FIRST } from "./written-off-rule";
/** SA-1506 PR-1a (B4): the held lines the routing rule reads; REQUIRED so no caller can leave them out. */
type HeldLinesForRouting = {
  lineItems: ReadonlyArray<{ status?: unknown; deliveredQty?: unknown }>;
};
import { isTerminalOrderStatus } from "../common/terminal-order-statuses";
import { DEPOSIT_MIRROR_STATUSES } from "./invoice-status-sets";
import { sumConfirmed } from "./payment-predicates";

/** W-3647: PAID only because its lines keep their discounts: it can be edited like a part-paid one. */
export const paidByDiscounts = (inv: any): boolean => {
  const kept = inv.status === InvoiceStatus.PAID ? keptDiscounts(inv.items ?? []) : 0;
  return kept > 0 && roundMoney(Number(inv.total) + kept) > sumConfirmed(inv.payments ?? []);
};

/** Which fully PAID deposit invoice follows a change of its order: `true` one paid by its discounts, "any" one paid with money too. */
export type PaidDeposit = boolean | "any";
export const paidDepositFollows = (inv: any, take?: PaidDeposit): boolean =>
  inv.status === InvoiceStatus.PAID && (take === "any" || (!!take && paidByDiscounts(inv)));

/**
 * #2178 — the ONE selection of the invoices an UNDELIVERED order edit reverts to DRAFT
 * (`InvoicesService.revertLinkedInvoicesForOrderEdit`), lifted out of that method so the inline-return
 * preflight can price against the matching set as it will be AFTER the revert: the revert turns these
 * into DRAFTs of an undelivered order, which the matching set (§3.1) does not include. One predicate,
 * never a second copy.
 *
 * The order's own non-batch SENT/VIEWED/OVERDUE invoices, minus the exempt deposit mirror: a
 * deposit-carrying invoice that is the order's SOLE non-void invoice, on an order not yet
 * DELIVERED/CANCELLED, stays SENT (the widened reconcile re-syncs it, and its payments stay attached
 * to a still-issued document). The fence reads run only when a deposit invoice is in play, so an order
 * with no deposit mirror issues exactly the one query it always did.
 */
export interface EditRevertCandidate {
  id: string;
  invoiceNumber: string;
  internalNotes: string | null;
  depositPercent: unknown;
}

interface RevertSetDb {
  invoice: {
    findMany(args: unknown): Promise<any[]>;
    count(args: unknown): Promise<number>;
  };
  order: { findFirst(args: unknown): Promise<{ status: string } | null> };
}

export async function selectEditRevertedInvoices(
  db: RevertSetDb,
  orderId: string,
): Promise<EditRevertCandidate[]> {
  const linked: EditRevertCandidate[] = await db.invoice.findMany({
    where: {
      orderId,
      deliveryBatchId: null,
      status: { in: [InvoiceStatus.SENT, InvoiceStatus.VIEWED, InvoiceStatus.OVERDUE] },
    },
    select: { id: true, invoiceNumber: true, internalNotes: true, depositPercent: true },
  });
  if (!linked.some((inv) => inv.depositPercent != null)) return linked;
  return (await depositMirrorExempt(db, orderId))
    ? linked.filter((inv) => inv.depositPercent == null)
    : linked;
}

/** The WP-D1 fence, one copy: the order is not DELIVERED/CANCELLED and the deposit mirror is its SOLE non-void invoice. */
async function depositMirrorExempt(db: RevertSetDb, orderId: string): Promise<boolean> {
  const order = await db.order.findFirst({ where: { id: orderId }, select: { status: true } });
  const nonVoidCount = await db.invoice.count({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
  });
  return !!order && !isTerminalOrderStatus(order.status) && nonVoidCount === 1;
}

/** SA-1144: the invoice statuses that hold money or are closed. ONE list, read by `selectEditBlockingInvoices` and by `EDIT_BLOCKING_INVOICE_WHERE`. */
export const EDIT_BLOCKING_STATUSES: InvoiceStatus[] = [
  InvoiceStatus.PAID,
  InvoiceStatus.PARTIAL,
  InvoiceStatus.WRITTEN_OFF,
];

/**
 * SA-1144 Decisions 6 and 7: the Prisma where-fragment for an ORDER'S invoices (`invoices: { none: EDIT_BLOCKING_INVOICE_WHERE }`): a non-VOID,
 * non-batch invoice that is PAID, PARTIAL or WRITTEN_OFF, or that carries a live (non-VOID) payment. The customer-level auto-merge reads it
 * so a paid order is never a merge target (the new order is created on its own, never refused at placement). Broader than the edit refusal
 * on purpose: a PARTIAL deposit mirror and a SENT invoice with a payment are also not merge targets.
 */
export const EDIT_BLOCKING_INVOICE_WHERE = {
  deliveryBatchId: null,
  status: { not: InvoiceStatus.VOID },
  OR: [
    { status: { in: EDIT_BLOCKING_STATUSES } },
    // SA-1156: any live payment locks a non-DRAFT invoice; on a DRAFT only money the post-edit settle does NOT re-adjust does
    // scan-ok: draft-payment-not-void: this is a lock selection (any live payment), never a summed paid figure
    {
      status: { not: InvoiceStatus.DRAFT },
      payments: { some: { status: { not: "VOID" as const } } },
    },
    // scan-ok: draft-payment-not-void: a lock selection; the settle's own filter is the one predicate (SA-1156)
    {
      status: InvoiceStatus.DRAFT,
      payments: {
        some: { status: { not: "VOID" as const }, NOT: SETTLE_ADJUSTED_PAYMENT_WHERE },
      },
    },
  ],
};

export interface EditBlockingInvoice extends EditRevertCandidate {
  status: string;
}

/**
 * SA-1144 (W-871 reopened, Decision 7): the order's own invoices a pre-delivery edit must refuse on: the SAME where-fragment the merge
 * filter reads (`EDIT_BLOCKING_INVOICE_WHERE`: non-VOID, non-batch, PAID / PARTIAL / WRITTEN_OFF, or carrying a live payment), minus the
 * WP-D1 fence: a deposit mirror that is the order's sole non-void invoice stays exempt while it is neither PAID nor WRITTEN_OFF (the
 * widened reconcile keeps it in step; the deposit flow). A fully PAID one is exempt only as `paidDepositFollows` says; the office's
 * own edit is then judged on the new total by `assertPaidDepositCovered`. One query, plus the fence reads only when such a deposit
 * invoice is in play.
 */
export async function selectEditBlockingInvoices(
  db: RevertSetDb,
  orderId: string,
  paidDeposit: PaidDeposit = true,
): Promise<EditBlockingInvoice[]> {
  const held: EditBlockingInvoice[] = await db.invoice.findMany({
    where: { orderId, ...EDIT_BLOCKING_INVOICE_WHERE },
    select: {
      id: true,
      invoiceNumber: true,
      internalNotes: true,
      depositPercent: true,
      status: true,
      total: true,
      items: true,
      payments: true,
    },
  });
  const fenceCandidate = (inv: EditBlockingInvoice) =>
    inv.depositPercent != null &&
    (inv.status === InvoiceStatus.DRAFT ||
      DEPOSIT_MIRROR_STATUSES.includes(inv.status as InvoiceStatus) ||
      paidDepositFollows(inv, paidDeposit));
  if (!held.some(fenceCandidate)) return held;
  return (await depositMirrorExempt(db, orderId))
    ? held.filter((inv) => !fenceCandidate(inv))
    : held;
}

function hasPaymentsRefusal(first: { invoiceNumber: string; status: string }) {
  const closed = EDIT_BLOCKING_STATUSES.includes(first.status as InvoiceStatus);
  return new BadRequestException({
    code: API_ERROR_CODES.ORDER_EDIT_INVOICE_HAS_PAYMENTS,
    message: !closed
      ? `This order can't be edited while invoice ${first.invoiceNumber} has payments recorded. ` +
        `Void the invoice or remove its payments first.`
      : first.status === InvoiceStatus.WRITTEN_OFF
        ? `Invoice ${first.invoiceNumber} is written off, so this order's items can't change here. ` +
          `Put the extra items on a new order. ${TAKE_BACK_FIRST}`
        : `Invoice ${first.invoiceNumber} has payments recorded, so this order's items can't change here. ` +
          `Remove its payments first, or put the extra items on a new order.`,
  });
}

/**
 * W-3671: before delivery no money moves off an invoice, so a paid deposit invoice follows its order only while the new total
 * covers every payment recorded on it, uncleared ones too. Asked in the edit's transaction once the order holds the new total;
 * the invoice row has been locked since `revertLinkedInvoicesToDraft`, and that one lets only the order's sole invoice through.
 */
export async function assertPaidDepositCovered(tx: any, orderId: string): Promise<void> {
  const paid = await tx.invoice.findFirst({
    where: {
      ...{ orderId, deliveryBatchId: null },
      ...{ status: InvoiceStatus.PAID, depositPercent: { not: null } },
    },
    include: { items: true, payments: true, order: { select: { total: true } } },
  });
  if (!paid || paidByDiscounts(paid)) return;
  if (remainingCapacity(Number(paid.order.total), paid.payments) < 0)
    throw hasPaymentsRefusal(paid);
}

/**
 * SA-1060 A-4 (M1): the invoices the Returns section's QUOTE must leave out while the operator is editing `orderId`, so the
 * screen prices the same post-revert matching set the edit's dry run and capture do (`preflightCapture`, `revertOrderId`).
 *
 * Reads the order (this customer's, in this tenant: any other is a 400 SOURCE_SALE_INVALID, never a probe) and applies the
 * edit's own routing rule, never a second copy: `resyncsInPlace(order.status, carrierEditGuard)` is true for an order that is out
 * for delivery, partly or fully delivered, or with the carrier, and then nothing reverts, so `[]`. Otherwise the revert runs and
 * the ids are `selectEditRevertedInvoices`' own (the order's non-batch SENT/VIEWED/OVERDUE invoices, minus an exempt deposit
 * mirror). `featureConfig` is the one reader of the business's billing moment, and it is required, so no caller reads as not with the carrier by leaving it out.
 */
export async function quoteExcludedInvoiceIds(
  db: Omit<RevertSetDb, "order"> & {
    order: { findFirst(args: unknown): Promise<any> };
  },
  customerId: string,
  orderId: string,
  featureConfig: Parameters<typeof carrierEditGuard>[0]["featureConfig"],
): Promise<string[]> {
  const order: (CarrierOrder & { id: string; status: string } & HeldLinesForRouting) | null =
    await db.order.findFirst({
      where: { id: orderId, customerId },
      select: {
        id: true,
        status: true,
        fulfillPath: true,
        shippedAt: true,
        tenantId: true,
        lineItems: { select: { status: true, deliveredQty: true } },
      },
    });
  if (!order) {
    throw new BadRequestException({
      code: API_ERROR_CODES.SOURCE_SALE_INVALID,
      message: "That order isn't this customer's.",
    });
  }
  return (await editRevertedInvoicesFor(db, order, featureConfig)).map((inv) => inv.id);
}

/**
 * B1372 (SA-1177 K2): the invoices an items edit of `order` would turn back into drafts, by the edit's own routing rule and
 * selection (one copy: the Returns quote above and the order read's `editRevertsSentInvoices` both read it). `[]` when the
 * edit re-syncs in place (`resyncsInPlace`: out for delivery, partly or fully delivered, or with the carrier).
 */
/**
 * B1372 (SA-1177 K2, N2): ONE predicate for who meets the "this edit turns sent invoices back into drafts" confirm. The order
 * read lists the set for these roles only (`editRevertsSentInvoices`), and the edit transaction refuses an unconfirmed revert
 * for the same roles (`sentRevertNeedsAck`). A buyer or a driver never sees the confirm, so neither is ever asked for it.
 */
export function seesSentRevertConfirm(role: string | null | undefined): boolean {
  return role != null && role !== UserRole.CUSTOMER && role !== UserRole.DRIVER;
}

/**
 * B1372 N2: true when this items edit must carry `ackSentRevert` before it may revert a sent invoice: a staff editor (the
 * confirm's roles) who did not confirm. Never for the create path's own auto-merge (no confirm is shown there).
 */
export function sentRevertNeedsAck(
  user: { role?: string | null } | null | undefined,
  dto: { ackSentRevert?: boolean },
  opts?: { isCreateMerge?: boolean },
): boolean {
  return seesSentRevertConfirm(user?.role) && !opts?.isCreateMerge && dto.ackSentRevert !== true;
}

/**
 * W-3647, W-3671: THE list of what an order save can change about what its invoice bills: goods, the delivery fee, and a discount
 * or shipping typed on the invoice (`typed`, W-3150); a new money field of the edit belongs here. Notes, a reason, a credit list
 * (a payment), or lines and a fee sent back as they are change nothing, and never bring today's tax onto a paid invoice. In a full
 * list a line without an id is the order's only line of that product.
 */
function changesOrderMoney(
  dto: { items?: readonly DeliveredLockEntry[]; replaceAll?: boolean; shippingFee?: number },
  order: {
    shippingFee?: unknown;
    lineItems: ReadonlyArray<DeliveredLockLine & { status?: unknown }>;
  },
  typed?: unknown,
): boolean {
  const live = order.lineItems.filter((l) => l.status !== "CANCELLED");
  const lineOf = (e: DeliveredLockEntry) => {
    const id = e.id ?? e.orderItemId;
    if (id || !dto.replaceAll) return order.lineItems.find((l) => l.id === id);
    const same = live.filter((l) => e.productId != null && l.productId === e.productId);
    return same.length === 1 ? same[0] : undefined;
  };
  const named = (dto.items ?? []).map((e) => ({ e, line: lineOf(e) }));
  const touched = named.some(
    ({ e, line }, i) =>
      !line || entryTouchesLine(e, line) || named.findIndex((n) => n.line === line) !== i,
  );
  const dropped = !!dto.replaceAll && live.some((l) => !named.some((n) => n.line === l));
  const fee = roundMoney(Number(order.shippingFee ?? 0));
  const newFee = dto.shippingFee != null && roundMoney(dto.shippingFee) !== fee;
  return touched || dropped || newFee || !!typed;
}

/** W-3627: the order's discount and nothing else. */
export const isDiscountAlone = (
  dto: { items?: ArrayLike<unknown> } & { [K in keyof UpdateOrderItemsDto]?: unknown },
): boolean =>
  dto.discountAmount != null &&
  !dto.items?.length &&
  !dto.replaceAll &&
  (dto.orderNotes ?? dto.shippingFee ?? dto.appliedCreditNotes) === undefined &&
  (dto.inlineReturn ?? dto.invoiceUpdate) === undefined;

/**
 * What an items edit may do to its order's invoices. `discountAlone`: it changes none of them. `paidDeposit`: a save that changes the order's money takes along a deposit
 * invoice paid by its discounts (W-3647), and the office's own save (or its total, asked) one paid with money too (W-3671). A
 * buyer, a driver, a merge, a correction and a save that carries a return or an invoice update are refused on that one.
 */
export function editRevertRules(
  user: Parameters<typeof sentRevertNeedsAck>[0],
  dto: { ackSentRevert?: boolean; inlineReturn?: unknown; invoiceUpdate?: unknown } & Parameters<
    typeof changesOrderMoney
  >[0],
  opts:
    | { isCreateMerge?: boolean; askOnly?: unknown; keepSent?: boolean; sale?: { typed?: unknown } }
    | undefined,
  order: Parameters<typeof changesOrderMoney>[1],
): { requireAck: boolean; paidDeposit: PaidDeposit; discountAlone: boolean } {
  const staff = user?.role === UserRole.OPERATOR || user?.role === UserRole.TENANT_ADMIN;
  // the order page's save; `keepSent` (W-3887) is its save with a note
  const own = !opts || !!opts.askOnly || !!opts.keepSent;
  const office = staff && own && !dto.inlineReturn && !dto.invoiceUpdate;
  return {
    requireAck: sentRevertNeedsAck(user, dto, opts),
    discountAlone: staff && !opts?.sale && isDiscountAlone(dto),
    paidDeposit: changesOrderMoney(dto, order, opts?.sale?.typed) && (office ? "any" : true),
  };
}

export async function editRevertedInvoicesFor(
  db: RevertSetDb,
  order: CarrierOrder & { id: string; status: string } & HeldLinesForRouting,
  featureConfig: Parameters<typeof carrierEditGuard>[0]["featureConfig"],
): Promise<EditRevertCandidate[]> {
  const guard = await carrierEditGuard(
    { featureConfig, prisma: { forTenant: () => db } as any },
    order,
  );
  if (resyncsInPlace(order.status, guard, holdsLiveDeliveredLine(order.lineItems))) return [];
  return selectEditRevertedInvoices(db, order.id);
}

/**
 * When an order with a SENT (non-draft) pending-mirror invoice is edited, bring
 * that invoice back to DRAFT so the edit re-syncs into it instead of silently
 * diverging (the "edit after send" price-drift class). Only invoices with ZERO
 * payments are auto-reverted; a paid/partly-paid invoice throws instead — money
 * must never silently detach from a sent document. Per-batch delivery invoices
 * (deliveryBatchId != null, only on delivered orders) are never touched. Returns
 * the reverted invoice ids (empty when there's nothing to revert). Call BEFORE
 * mutating the order, so a payment-block aborts the whole edit cleanly.
 *
 * WP-D1 EXEMPTION (B1): a deposit mirror issued at ORDER PLACEMENT is SENT on
 * purpose and must survive an edit. Reverting it would be IRREVERSIBLE — a
 * pre-delivery order-linked DRAFT can never be re-sent (assertOrderInvoiceUnlocked
 * refuses without the create-path-only `allowPreDelivery` hatch), so the deposit
 * the customer was asked to pay would silently un-issue. It doesn't need reverting
 * either: reconcileOrderDraftInvoice's widened branch keeps exactly this invoice in
 * lockstep with the edit while it stays SENT. The exemption therefore mirrors that
 * branch's fence EXACTLY — deposit-carrying, the order's SOLE non-void invoice, and
 * the order not yet DELIVERED/CANCELLED — so an invoice is skipped here only when
 * the reconcile provably picks it up. Anything outside the fence (split/partial
 * siblings, a delivered order) keeps the legacy revert, including its
 * throw-on-payments guard.
 *
 * `opts.lockRows` takes the SAME Invoice row lock `recordPayment` holds before counting that
 * invoice's payments, so a payment cannot commit between the count and the DRAFT flip. It is
 * opt-in because only a caller already inside a transaction can hold it usefully, and because
 * the row is then held for the rest of that tx — the caller owns keeping Invoice last in the
 * lock order (`lockRowsNoWait`). Contention surfaces as a retryable 409 (NOWAIT), not a wait.
 * The caller clears the display-unit snapshot of each returned id (SA-827 rule 5 / B1275: a DRAFT renders live): the
 * display helpers are named only by the owning services (invoice-unit-display-only.spec.ts, G1).
 * `opts.preflightOnly` (row 586, SA-814a item 4): only the payment-block throw, nothing written, so a caller outside
 * a transaction can refuse a paid mirror early without committing a revert a later binding 409 cannot undo.
 * `opts.requireAck` (B1372 N2): the editor did not confirm the revert (`sentRevertNeedsAck`), so a non-empty set is a 409
 * naming the invoices, read under the row lock and thrown before any write (the confirm is enforced where the state is true).
 */
export async function revertLinkedInvoicesToDraft(
  db: any,
  orderId: string,
  opts?: {
    lockRows?: boolean;
    preflightOnly?: boolean;
    requireAck?: boolean;
    paidDeposit?: PaidDeposit;
    discountAlone?: boolean;
  },
): Promise<string[]> {
  // SA-1144 (Decision 1): under the caller's tx the order's invoices are locked FIRST (the lock `recordPayment` takes), and both
  // sets are read from the locked rows, so a final payment cannot land between the read and the commit.
  if (opts?.lockRows) {
    const open: Array<{ id: string }> = await db.invoice.findMany({
      where: { orderId, deliveryBatchId: null, status: { not: InvoiceStatus.VOID } },
      select: { id: true },
    });
    await lockRowsNoWait(
      db,
      "Invoice",
      open.map((inv) => inv.id),
      "INVOICE_BUSY",
    );
  }
  if (opts?.discountAlone) return []; // W-3627
  // #2178: the ONE selection (incl. the exempt deposit mirror, which stays SENT) — shared with the
  // inline-return preflight, which prices against the matching set as it will be after this revert.
  const linked = await selectEditRevertedInvoices(db, orderId);
  // SA-1144: a paid, part-paid or written-off invoice (or one holding a live payment) cannot follow an edit of its order, so the
  // edit is refused (400) before anything is written.
  const blocking = await selectEditBlockingInvoices(db, orderId, opts?.paidDeposit);
  if (blocking.length > 0) throw hasPaymentsRefusal(blocking[0]);
  if (opts?.requireAck && !opts.preflightOnly && linked.length > 0) {
    const invoiceNumbers = linked.map((inv) => inv.invoiceNumber);
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_EDIT_REVERTS_SENT_INVOICE,
      message: `This edit turns invoice ${invoiceNumbers.join(", ")} back into a draft. Confirm to continue.`,
      invoiceNumbers,
    });
  }
  const reverted: string[] = [];
  for (const inv of linked) {
    // (under `lockRows` the row is already held: the lock above covers every non-void invoice of the order)
    if (opts?.preflightOnly) continue; // row 586: the read-only pre-tx check; the revert runs in the edit tx
    const auditLine = `[${new Date().toLocaleDateString()} — reverted to Draft: source order edited]`;
    await db.invoice.update({
      where: { id: inv.id },
      data: {
        status: InvoiceStatus.DRAFT,
        sentAt: null,
        pdfUrl: null,
        internalNotes: inv.internalNotes ? `${inv.internalNotes}\n${auditLine}` : auditLine,
      },
    });
    reverted.push(inv.id);
  }
  return reverted;
}
