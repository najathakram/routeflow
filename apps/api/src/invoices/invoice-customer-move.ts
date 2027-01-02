import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { InvoiceStatus, Prisma, UserRole } from "@prisma/client";
import { randomUUID } from "crypto";
import { roundMoney } from "@routeflow/pricing";
import type {
  InvoiceCustomerMoveRefusal,
  InvoiceCustomerMoveNextStep,
  InvoiceCustomerMoveOrderDetail,
  InvoiceCustomerMoveRefusalBody,
  InvoiceCustomerMovePaidBy,
} from "@routeflow/types";
import { writeAuditEvent } from "../audit/audit-event";
import { auditActorOf } from "../audit/request-actor";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { EntitlementsService } from "../billing/entitlements.service";
import {
  creditBeforeMove,
  judgeCreditMove,
  resolveCreditModeIfWired,
  type ResolvedCreditMode,
} from "../orders/credit-sites";
import { PolicyService } from "../policy/policy.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { RouteRealtime } from "../routes/route-realtime";
import { FeatureConfigService } from "../billing/feature-config.service";
import { assertChangeCustomerOn } from "./change-customer-switch";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { CLEARED_OVERRIDE_STAMP } from "../common/restriction-override-columns";
import { withAdvisoryLocks } from "../common/db-locks";
import { retryRouteTx } from "../common/tx-retry";
import { TERMINAL_ORDER_STATUSES } from "../common/terminal-order-statuses";
import { DISCOUNT_SOURCE_SELECT } from "../common/discount-tax-mode";
import { defaultSaleFulfilmentKind } from "../orders/default-sale-fulfilment";
import { creationChannelOf } from "../orders/line-author-channel";
import { isAdminInTenant } from "../common/admin-in-tenant";
import { PrismaService } from "../prisma/prisma.service";
import { findFiledPeriod, findGeneratedTobaccoReport } from "../regulated/filed-periods";
import { lockReturnCustomer, returnCustomerLockKey } from "../returns/return-customer-lock";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { orderFulfilmentKind } from "../selling-restrictions/sale-fulfilment";
import { stampRestrictionOverrides } from "../selling-restrictions/restriction-override-stamps";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import type { ChangeInvoiceCustomerDto } from "./dto/change-invoice-customer.dto";
import { editedItemsTotals } from "./invoice-edit-figures";
import * as iGate from "./invoice-restriction-gate";
import { confirmInvoiceLed } from "../orders/delivered-line-facts";
import { DELIVERED_STATUSES } from "../orders/order-pd-quantities";
import { returnToDraftInTx } from "./invoice-draft-return";
import { externalPaidOn, lockInvoiceRow, REVERTABLE_STATUSES } from "./invoice-send-guard";
import { isNsfLine, type NsfLineFacts } from "./nsf-line";
import { changedMeanwhile, movedSaleOf, readMoveSet, type MoveSet } from "./customer-move-set";
import { lastCustomerMove } from "./invoice-moved-from";
import { movedLines } from "./moved-prices";
import {
  lockMoveRun,
  moveOnRun,
  NOT_STARTED,
  othersOnStop,
  type RunPlace,
} from "./customer-move-run";
import { stampMsrpSnapshots } from "./msrp-snapshots";
import { withOrderBillingLock } from "./order-billing-lock";
import { differsBeyond, orderAllocationToleranceCents } from "./stored-tax-state";

/**
 * W-1850 F4: PATCH /invoices/:id (and its edit-preview) accept the create body's `customerId` and never write it, so a
 * different one used to answer 200 with the customer unchanged. A different id is now a coded 400 before anything is
 * read or written; an absent id, or the stored one echoed back (the composer sends it on every draft save), is a no-op.
 * Moving an invoice to another customer is its own command (`POST /invoices/:id/change-customer`, below).
 */
export function assertNoCustomerChangeInEdit(
  stored: { customerId: string },
  dto: { customerId?: string | null },
): void {
  if (dto.customerId == null || dto.customerId === stored.customerId) return;
  throw new BadRequestException({
    code: API_ERROR_CODES.INVOICE_CUSTOMER_CHANGE_NOT_IN_EDIT,
    message:
      "Saving cannot change the customer. Use Change customer on the invoice to move it to another customer.",
  });
}

/**
 * The words of each refusal. The shared copy map in `@routeflow/types` (INVOICE_CUSTOMER_MOVE_COPY) holds the same
 * sentences for the clients; the API imports that package only as a type (api-error-codes.ts), so this is the local copy
 * and `invoice-customer-move.parity.spec.ts` pins the two together.
 */
export const MOVE_REFUSAL_COPY: Record<
  InvoiceCustomerMoveRefusal,
  { message: string; nextStep: InvoiceCustomerMoveNextStep | null }
> = {
  STALE: {
    message: "Someone changed this invoice since you opened it. Reload it and try again.",
    nextStep: null,
  },
  NOT_DRAFT: {
    message: "Only a draft invoice can change customer. Return it to draft first.",
    nextStep: "REVERT_TO_DRAFT",
  },
  WHO_PAID: {
    message:
      "This invoice stays with the old customer unless the new customer paid it. To bill the new customer instead, give the old customer a credit memo, then create a new invoice.",
    nextStep: "CREDIT_MEMO",
  },
  CARD_OR_ONLINE: {
    message: "This invoice was paid by card or online, so it stays with the old customer.",
    nextStep: null,
  },
  EXCESS_KEPT: {
    message:
      "Part of this payment was kept as credit for the old customer, so the invoice stays with the old customer.",
    nextStep: null,
  },
  PAID_MONEY_LINKED: {
    message:
      "A credit, refund, bounced check, bounce fee or write-off is recorded on this invoice, so it stays with the old customer.",
    nextStep: null,
  },
  ORDER_LINKED: {
    message:
      "This invoice belongs to an order. Cancel the order or void the invoice, then bill the right customer.",
    nextStep: "OPEN_ORDER",
  },
  DELIVERY_BATCH: {
    message:
      "This invoice is part of a delivery. Void it and create a new one for the right customer.",
    nextStep: "VOID_INVOICE",
  },
  PAYMENT_RECORDED: {
    message:
      "A payment or credit is recorded on this invoice. Void it and create a new one for the right customer.",
    nextStep: "VOID_INVOICE",
  },
  PAYMENT_GROUP: {
    message:
      "A payment on this invoice also paid another invoice, so its customer can't change. Create a new invoice for the right customer.",
    nextStep: null,
  },
  CREDIT_MEMO_LINKED: {
    message:
      "A credit memo is linked to this invoice. Void it and create a new one for the right customer.",
    nextStep: "VOID_INVOICE",
  },
  OPEN_PAY_REQUEST: {
    message:
      "A payment request is open for this customer. Let it finish or cancel it, then try again.",
    nextStep: null,
  },
  LINKED_DOCUMENT: {
    message:
      "This invoice is linked to another document. Void it and create a new one for the right customer.",
    nextStep: "VOID_INVOICE",
  },
  COMMISSION_CLAIMED: {
    message:
      "A sales commission on this invoice was already claimed. Void it and create a new one for the right customer.",
    nextStep: "VOID_INVOICE",
  },
  TARGET_INVALID: {
    message: "This customer can't be billed. Pick a different customer.",
    nextStep: null,
  },
  TARGET_INACTIVE: {
    message: "This customer is inactive. Pick an active customer.",
    nextStep: null,
  },
  TOTALS_WOULD_CHANGE: {
    message:
      "Moving this invoice would change what it bills (tax or currency). Void it and create a new one for this customer.",
    nextStep: "VOID_INVOICE",
  },
  FILED_PERIOD: {
    message:
      "This invoice has regulated sales in a filed period. Void it and record a new invoice for the right customer.",
    nextStep: "VOID_INVOICE",
  },
};

/** PAYMENT_GROUP on a PAID invoice; pinned equal to the shared `INVOICE_CUSTOMER_MOVE_PAID_GROUP_MESSAGE`. */
export const MOVE_PAID_GROUP_MESSAGE =
  "This payment also covers another invoice, so this invoice stays with the old customer.";

/**
 * W-1909: a VOID invoice in a filed tax month. The usual FILED_PERIOD sentence tells the user to void the invoice; a void
 * one is already void. Pinned equal to `INVOICE_CUSTOMER_MOVE_VOID_FILED_PERIOD_COPY` by the parity spec.
 */
export const MOVE_VOID_FILED_PERIOD_COPY: {
  message: string;
  nextStep: InvoiceCustomerMoveNextStep | null;
} = {
  message:
    "This invoice's tax month is already filed, so its customer can't change. Create a new invoice for the right customer.",
  nextStep: null,
};

/**
 * W-1909 PR-2 (the W-1913 panel's dead end): voidInvoice refuses an invoice with cash, check or card money on it, so no
 * refusal may send the user to "void it" while such money sits there. Pinned equal to the shared
 * `INVOICE_CUSTOMER_MOVE_EXTERNAL_PAYMENT_COPY` by the parity spec.
 */
export const MOVE_EXTERNAL_PAYMENT_COPY: {
  message: string;
  nextStep: InvoiceCustomerMoveNextStep | null;
} = {
  message:
    "A payment is recorded on this invoice. To move it, first use Void payment on it, then void the invoice and create a new one for the right customer.",
  nextStep: null,
};

/** Pinned equal to the shared `INVOICE_CUSTOMER_MOVE_SENT_PAYMENT_COPY` / `_UNCLEARED_COPY` / `_WRITTEN_OFF_COPY`. */
export const MOVE_SENT_PAYMENT_MESSAGE =
  "A payment is recorded on this invoice. To move it, first use Void payment on it, then try again.";
export const MOVE_PAID_REOPEN_MESSAGE =
  "A payment is recorded on this paid invoice. To move it, reopen the invoice, use Void payment on the payment, then change the customer.";
/** NOT_DRAFT with cash, check or card money on it: the sentence for the state (Void payment is hidden on PAID, so reopen first). */
export const MOVE_PAID_REOPEN_ORDER_MESSAGE =
  "A payment is recorded on this paid invoice. To move it, reopen the invoice and use Void payment on the payment, then choose Change again. If this invoice's order doesn't allow the move, you'll be told what to do next.";
export const MOVE_COUNTER_SALE_MESSAGE =
  "This is a paid counter sale, so it can't change customer yet.";
const externalMoneyMessage = (
  status: string,
  sent: boolean,
  pending: boolean,
  f: { orderId: string | null; walkInSale?: boolean },
): string => {
  if (status === InvoiceStatus.PAID) {
    // The reopen guard refuses a paid walk-in sale (WALK_IN_SALE_PAID), so no reopen path is named for it.
    if (f.walkInSale) return MOVE_COUNTER_SALE_MESSAGE;
    return f.orderId ? MOVE_PAID_REOPEN_ORDER_MESSAGE : MOVE_PAID_REOPEN_MESSAGE;
  }
  if (pending) return MOVE_UNCLEARED_MESSAGE;
  return sent ? MOVE_SENT_PAYMENT_MESSAGE : MOVE_EXTERNAL_PAYMENT_COPY.message;
};
export const MOVE_UNCLEARED_MESSAGE =
  "A payment on this invoice hasn't cleared yet. Use Void payment on it first, then try again.";
/** W-2616: pinned equal to the shared `INVOICE_CUSTOMER_MOVE_ASK_ADMIN_MESSAGE` / `_VOID_PAYMENT_FIRST_MESSAGE`. */
export const MOVE_ASK_ADMIN_MESSAGE = "Ask an admin to change the customer.";
export const MOVE_VOID_PAYMENT_FIRST_MESSAGE = "Void the payment first, then change the customer.";
export const MOVE_WRITTEN_OFF_MESSAGE =
  "This invoice is written off, so its customer can't change. To change that, take the write-off back on the invoice first.";

/** A closed invoice (paid, part-paid, void) has no draft step; a credit alone does not stop a void. */
export const MOVE_CLOSED_MESSAGE =
  "Only a draft invoice can change customer. Void it and create a new one for the right customer.";

/** TARGET_INACTIVE names the customer (the shared `invoiceCustomerMoveInactiveMessage`, pinned by the parity spec). */
export const moveInactiveMessage = (name: string): string =>
  `${name} is inactive. Pick an active customer.`;

/**
 * `BuyerPaymentRequest` statuses that hold a customer's pay request open. Mirrors `OPEN_REQUEST_STATUSES`
 * (payment-requests.service.ts:39, not exported, and that module imports InvoicesService, so importing it here would
 * be a cycle); `invoice-customer-move.parity.spec.ts` pins the two literals together. APPROVED is not open.
 */
export const OPEN_PAY_REQUEST_STATUSES = ["PENDING", "SETTLING"] as const;

/**
 * W-1854 (W-1850 PR-2): what the order of a New-sale invoice must look like for the invoice to move WITH it. Plain facts,
 * read by `readOrderFacts` and judged by `orderAdmits` (one rule, run on the pre-read and on the locked rows).
 */
export interface MoveOrderFacts {
  status: string;
  customerId: string;
  routeRunId: string | null;
  routeRunStopId: string | null;
  fulfillPath?: string;
  templateId: string | null;
  counterSale: boolean;
  source: string | null;
  sourceRecorded: boolean | null;
  taxRateSource: string | null;
  /** Live invoices of the order that would stay behind (W-3910: those of the set move too). */
  otherLiveInvoices: number;
  /** The first of them, named in the sentence a void invoice gets. */
  otherInvoice?: { id: string; invoiceNumber: string } | null;
  /** Return rows of ANY status by `orderId`, or whose items name this order as their source. */
  returns: number;
  orderCreditNotes: number;
  transactions: number;
  /** PENDING change requests plus unresolved review flags. */
  openReviews: number;
  /** This invoice's delivery batch, when it has one: one tied to another route stop or shared with another invoice is refused. */
  batch: { routeRunStopId: string | null; otherInvoices: number } | null;
  /**
   * W-1913 PR-B: the order's route stop, read for a route order. The counts are `othersOnStop`'s; a finished stop
   * moves with its order only when no other order is on it.
   */
  stop?: { status: string; runId: string; others: number; liveOthers: number } | null;
}

/** W-1913 PR-B S1: an order whose stop has begun and isn't finished. */
export const MOVE_ON_THE_ROAD_MESSAGE =
  "This order is still on the road. Move it after it's delivered.";
/** W-3620: the driver is at the order's stop. Pinned equal to the shared `INVOICE_CUSTOMER_MOVE_AT_STOP_MESSAGE`. */
export const MOVE_AT_STOP_MESSAGE = "The driver is at this stop now. Try again when they finish.";

/**
 * W-3620: this order's goods are still to be handed over, so the law asks about the new customer's licence, as a new order
 * for them does. A DRAFT order is asked when it becomes a sale.
 */
const goodsToGo = (o: MoveOrderFacts | null): boolean =>
  o != null && o.status !== "DRAFT" && !TERMINAL_ORDER_STATUSES.some((t) => t === o.status);

/** The order keeps its run and stop: off the run, the cash taken at its door would leave the driver's count (W-3910). */
const keepsStop = (o: MoveOrderFacts): boolean =>
  o.status === "DELIVERED" ||
  (o.status === "PARTIALLY_DELIVERED" &&
    (o.routeRunStopId ? o.stop?.status === "COMPLETED" : o.routeRunId != null));

/**
 * The admission set for a New-sale (office, single-invoice) order, delivered or not (W-3620): the invoice moves with its order only when
 * ALL of these hold. Returns the FIRST rule that fails (the screen words its next step by it), or null when the order is
 * admitted; anything else is `ORDER_LINKED`. The buyer-portal test is the one predicate the line-author channel uses
 * (`creationChannelOf`): a legacy row with `sourceRecorded` false is not the portal. The names are pinned to the shared
 * `INVOICE_CUSTOMER_MOVE_ORDER_DETAIL_VALUES` by invoice-customer-move.order-admission.spec.ts.
 */
export function orderRefusalDetail(
  o: MoveOrderFacts,
  targetExempt: boolean,
): InvoiceCustomerMoveOrderDetail | null {
  const routed = o.routeRunId != null || o.routeRunStopId != null;
  // W-3620: an undelivered order moves too, unless its stop has begun.
  if (!keepsStop(o) && o.routeRunStopId != null && !NOT_STARTED.has(o.stop?.status ?? ""))
    return "ORDER_STATUS";
  if (o.otherLiveInvoices !== 0) return "OTHER_INVOICE";
  if (routed && keepsStop(o)) {
    // W-1913 PR-B: a delivered order on a finished stop moves with its stop; no stop facts = ROUTE.
    if (!o.stop || o.routeRunStopId == null) return "ROUTE";
    if (o.stop.status !== "COMPLETED") return "ORDER_STATUS";
    if (o.stop.others !== 0) return "STOP_SHARED"; // the proof is the other orders' too (W-3896)
  }
  if (
    o.batch != null &&
    ((o.batch.routeRunStopId != null && !(routed && o.batch.routeRunStopId === o.routeRunStopId)) ||
      o.batch.otherInvoices !== 0)
  )
    return "DELIVERY_BATCH";
  if (o.counterSale) return "COUNTER_SALE";
  if (o.returns !== 0) return "RETURN";
  if (o.orderCreditNotes !== 0) return "CREDIT_NOTE";
  if (o.transactions !== 0) return "TRANSACTION";
  if (o.openReviews !== 0) return "OPEN_REVIEW";
  if (o.templateId != null) return "TEMPLATE";
  if (creationChannelOf(o) === "BUYER_PORTAL") return "BUYER_PORTAL";
  if ((o.taxRateSource === "CUSTOMER_EXEMPT") !== targetExempt) return "TAX_EXEMPTION";
  return null;
}

export const orderAdmits = (o: MoveOrderFacts, targetExempt: boolean): boolean =>
  orderRefusalDetail(o, targetExempt) === null;

/** W-3910: pinned equal to the shared `invoiceCustomerMoveOtherStays` by the order-admission spec. */
export const moveOtherStaysMessage = (number: string): string =>
  `${number} can't move yet, so nothing moved.`;

/** What the refusal rule reads: plain facts, gathered by `readMoveFacts` and re-gathered under the row lock. */
export interface CustomerMoveFacts {
  /** The token the editor holds, and the row's own. */
  expectedUpdatedAt: string;
  updatedAt: Date | string;
  status: string;
  orderId: string | null;
  deliveryBatchId: string | null;
  /** InvoicePayment rows that are not VOID: payments, CREDIT_NOTE and ADVANCE applications, DRAFT ones too. */
  livePayments: number;
  /** W-1909 PR-2: cash, check and card money on the invoice (`externalPaidOn`), the amount voidInvoice refuses on. */
  externalPaid?: number;
  /** W-1909 PR-2: some of that cash/check/card money has not cleared (a post-dated check, an unconfirmed payment). */
  externalPending?: boolean;
  /**
   * W-1915: InvoicePayment rows of ANY status, on another invoice whose customer is not the target, in a payment group
   * that one of this invoice's rows (any status) belongs to. A move would split the check across two customers.
   */
  sharedReceiptRows: number;
  /** An order-linked invoice of the shared Walk-in customer (a counter sale): reopen is always refused for it (W-861). */
  walkInSale?: boolean;
  /** Non-VOID credit notes by `invoiceId` or `appliedToInvoiceId`, plus every CreditNoteApplyBlock row. */
  creditMemoLinks: number;
  /**
   * W-1909 PR-3 (the ONE admission): the actor is an admin of this tenant (`isAdminInTenant`). With `anyPaymentRows` and
   * `nsfFeeLine` below it decides whether a SENT, VIEWED or OVERDUE invoice goes to the one-step move; every other sent
   * case keeps today's NOT_DRAFT answer.
   */
  actorIsAdmin: boolean;
  /** InvoicePayment rows of ANY status (a VOID or bounced one included); only read for a sent invoice. */
  anyPaymentRows: boolean;
  /** The invoice carries an NSF bounce-fee line (`isNsfLine`: stamped, or an un-backfilled description prefix). */
  nsfFeeLine: boolean;
  /** W-1913: set only for an admin on a PAID invoice (an answer or an exact Undo); absent keeps today's NOT_DRAFT. */
  paidBy?: InvoiceCustomerMovePaidBy | null;
  paidMoney?: PaidMoneyFacts;
  /** W-1913: the audit row of the move this one undoes; an Undo writes it, never an answer. */
  undoOf?: string | null;
  /** W-1913 PR-B: the request named the last move (`dto.undoOf`) and this move exactly reverses it; stored as an Undo. */
  undoExempt?: string | null;
  /** PENDING / SETTLING pay requests of the OLD customer by customerId, or naming this invoice. */
  openPayRequests: number;
  invoiceGroupId: string | null;
  feeForPaymentId: string | null;
  legacyDocumentId: string | null;
  recurringInvoiceId: string | null;
  estimateLinks: number;
  /** Commission accruals on this invoice that carry a claim or an adjustment. */
  claimedCommission: number;
  /** W-2616: invoice-led and the invoice has an order. Read only for a sent or paid one; absent = no. */
  saleInvoice?: boolean;
  /** The order's facts when the invoice has one (PR-2); null for an order-less invoice. */
  order: MoveOrderFacts | null;
  target: {
    targetExempt: boolean;
    sameCustomer: boolean;
    deleted: boolean;
    supplierOnly: boolean;
    walkIn: boolean;
    /** W-1909: the target's login is not ACTIVE (INACTIVE or SUSPENDED), unless this is the Undo of the last move. */
    inactive: boolean;
    name: string;
  };
  /** True when any billed figure would differ at the target (currency, exemption, or the re-total). */
  totalsWouldChange: boolean;
  /** True when a regulated sale of this invoice sits in a month that has a filing or a tobacco report. */
  filedPeriod: boolean;
}

/** W-1903: the three facts of a customer a document can be billed to: not removed, not supplier-only, not the walk-in account. */
export function billableCustomerFacts(f: {
  deleted: boolean;
  supplierOnly: boolean;
  walkIn: boolean;
}): boolean {
  return !f.deleted && !f.supplierOnly && !f.walkIn;
}

/** The columns `isBillableCustomer` reads. */
export const BILLABLE_CUSTOMER_SELECT = {
  deletedAt: true,
  supplierOnly: true,
  isWalkIn: true,
} as const;

/** `billableCustomerFacts` over a customer row (null, a missing customer, is not billable): the move's target rule, shared. */
export function isBillableCustomer(
  c: { deletedAt?: unknown; supplierOnly?: unknown; isWalkIn?: unknown } | null | undefined,
): boolean {
  return (
    !!c &&
    billableCustomerFacts({
      deleted: c.deletedAt != null,
      supplierOnly: !!c.supplierOnly,
      walkIn: c.isWalkIn === true,
    })
  );
}

/** W-1913 P3/P4: what the payment rows of a PAID invoice are, any status (`readPaidMoney`). */
export interface PaidMoneyFacts {
  cardOrOnline: boolean;
  groupTouchesOther: boolean;
  excessKept: boolean;
  linkedMoney: boolean;
}

/** W-1913: the one admission of a PAID invoice (admin, an answer or an exact Undo is in `paidBy`); P-conditions follow. */
export const paidAdmits = (f: CustomerMoveFacts): boolean =>
  f.status === InvoiceStatus.PAID && f.actorIsAdmin && f.paidBy != null && f.paidMoney != null;

function paidRefusal(f: CustomerMoveFacts): InvoiceCustomerMoveRefusal | null {
  const m = f.paidMoney!;
  if (f.paidBy !== "NEW_CUSTOMER") return "WHO_PAID";
  if (m.cardOrOnline) return "CARD_OR_ONLINE";
  if (m.excessKept) return "EXCESS_KEPT";
  if (m.linkedMoney || f.nsfFeeLine) return "PAID_MONEY_LINKED";
  return null;
}

/**
 * W-1909 PR-3 (owner 2026-12-10, "One step, admins only"): a SENT, VIEWED or OVERDUE invoice is admitted to the one-step
 * move ONLY for an admin, with no payment row in any status and no NSF fee line. Everything else about such an invoice
 * (payments, credits, orders, filings...) is judged by the rules below, unchanged; the rest keep the NOT_DRAFT answer.
 */
export const oneStepAdmits = (f: CustomerMoveFacts): boolean =>
  (REVERTABLE_STATUSES as readonly string[]).includes(f.status) &&
  f.actorIsAdmin &&
  !f.anyPaymentRows &&
  !f.nsfFeeLine;

/** The automatic reason of an exact Undo, plain words: History shows it as is. The link to the undone move is `meta.extra.undoOf`. */
export const UNDO_REASON = "Undo of the earlier move";

/** What an audit row stores as the reason: the typed one, else the Undo sentence for an exact Undo. */
const moveReason = (f: CustomerMoveFacts, typed: string | undefined | null) =>
  typed?.trim() ? typed : f.undoExempt ? UNDO_REASON : (typed ?? null);

/**
 * THE refusal rule, one pure function (L-081): run on the pre-read and again on the row read under the lock. First hit
 * wins, one code each, in the order the shared list names them. The selling restriction for the target is judged after
 * this, by its own gate (its own 409 and acknowledgement).
 */
export function customerMoveRefusal(f: CustomerMoveFacts): InvoiceCustomerMoveRefusal | null {
  if (new Date(f.expectedUpdatedAt).getTime() !== new Date(f.updatedAt).getTime()) return "STALE";
  // W-1909: a VOID invoice moves too (it stays VOID); every other refusal below runs unchanged for both.
  if (
    f.status !== InvoiceStatus.DRAFT &&
    f.status !== InvoiceStatus.VOID &&
    !oneStepAdmits(f) &&
    !paidAdmits(f)
  )
    return "NOT_DRAFT";
  // W-1913: the P-conditions first; only once they pass does a PAID invoice skip the generic payment rules below.
  const paid = paidAdmits(f);
  const paidRefused = paid ? paidRefusal(f) : null;
  if (paidRefused) return paidRefused;
  if (f.orderId && !(f.order && orderAdmits(f.order, f.target.targetExempt))) return "ORDER_LINKED";
  if (!f.orderId && f.deliveryBatchId) return "DELIVERY_BATCH"; // an order's own batch is judged in `orderAdmits`
  if (f.livePayments > 0 && !paid) return "PAYMENT_RECORDED";
  if (paid ? f.paidMoney!.groupTouchesOther : f.sharedReceiptRows > 0) return "PAYMENT_GROUP";
  if (f.creditMemoLinks > 0) return "CREDIT_MEMO_LINKED";
  if (f.openPayRequests > 0) return "OPEN_PAY_REQUEST";
  if (
    (f.invoiceGroupId && !f.orderId) || // W-3910: with an order the whole group is in the set
    f.feeForPaymentId ||
    f.legacyDocumentId ||
    f.recurringInvoiceId ||
    f.estimateLinks > 0
  )
    return "LINKED_DOCUMENT";
  if (f.claimedCommission > 0) return "COMMISSION_CLAIMED";
  if (f.target.sameCustomer || !billableCustomerFacts(f.target)) return "TARGET_INVALID";
  if (f.target.inactive) return "TARGET_INACTIVE";
  if (f.totalsWouldChange) return "TOTALS_WOULD_CHANGE";
  if (f.filedPeriod) return "FILED_PERIOD";
  return null;
}

/** The failing rule of the order, for an ORDER_LINKED body (null for an order-less invoice). */
const orderDetailOf = (f: CustomerMoveFacts) =>
  f.order ? orderRefusalDetail(f.order, f.target.targetExempt) : null;

export function refusalError(
  reason: InvoiceCustomerMoveRefusal,
  status: string,
  f: CustomerMoveFacts,
  other?: { id: string; invoiceNumber: string }, // W-3910: another invoice of the sale can't move, so none does
): never {
  const targetName = f.target.name;
  // A void invoice whose order has a live invoice points to that invoice first, whatever state the order is in.
  const detail =
    status === InvoiceStatus.VOID && f.order?.otherInvoice && orderDetailOf(f) === "ORDER_STATUS"
      ? "OTHER_INVOICE"
      : orderDetailOf(f);
  const external = (f.externalPaid ?? 0) > 0.001;
  const begun = reason === "ORDER_LINKED" && detail === "ORDER_STATUS" && !!f.order?.stop;
  const atStop = begun && f.order?.stop?.status === "IN_PROGRESS";
  const onRoad = begun && !atStop && !["CANCELLED", "REFUSED"].includes(f.order!.status);
  let { message, nextStep } = MOVE_REFUSAL_COPY[reason];
  if (onRoad) ({ message, nextStep } = { message: MOVE_ON_THE_ROAD_MESSAGE, nextStep: null });
  if (atStop) ({ message, nextStep } = { message: MOVE_AT_STOP_MESSAGE, nextStep: null });
  if (reason === "FILED_PERIOD" && status === InvoiceStatus.VOID)
    ({ message, nextStep } = MOVE_VOID_FILED_PERIOD_COPY);
  if (reason === "TARGET_INACTIVE" && targetName) message = moveInactiveMessage(targetName);
  if (reason === "PAYMENT_GROUP" && status === InvoiceStatus.PAID)
    ({ message, nextStep } = { message: MOVE_PAID_GROUP_MESSAGE, nextStep: null });
  let step: InvoiceCustomerMoveNextStep | null = nextStep;
  let creditOnly = false;
  // W-2616: a sale is edited as it stands, so it never names Revert to draft or Reopen.
  let saleStep: "ASK_ADMIN" | "VOID_PAYMENT" | "VOID_INVOICE" | undefined;
  if (reason === "NOT_DRAFT" && f.saleInvoice) {
    const sent = (REVERTABLE_STATUSES as readonly string[]).includes(status);
    const counterSale = external && f.walkInSale && status === InvoiceStatus.PAID;
    // Staff are never given a step that ends in "ask an admin": they read it at once (ruling 13:20Z).
    if (!f.actorIsAdmin) saleStep = counterSale ? undefined : "ASK_ADMIN";
    else if (external && status === InvoiceStatus.PAID && !counterSale) saleStep = "VOID_PAYMENT";
    else if (sent && f.livePayments === 0) saleStep = "VOID_INVOICE";
  }
  if (saleStep) {
    ({ message, step } =
      saleStep === "ASK_ADMIN"
        ? { message: MOVE_ASK_ADMIN_MESSAGE, step: null }
        : saleStep === "VOID_PAYMENT"
          ? { message: MOVE_VOID_PAYMENT_FIRST_MESSAGE, step: null }
          : { message: MOVE_CLOSED_MESSAGE, step: "VOID_INVOICE" as const });
  } else if (reason === "NOT_DRAFT") {
    // Revert to draft is the step only for a sent invoice with no payment row (revertRefusal refuses any); a closed one
    // is voided and re-entered, except where voidInvoice refuses it too (money received, written off).
    const sent = (REVERTABLE_STATUSES as readonly string[]).includes(status);
    if (status === InvoiceStatus.WRITTEN_OFF)
      ({ message, step } = { message: MOVE_WRITTEN_OFF_MESSAGE, step: null });
    else if (sent && f.livePayments === 0) step = "REVERT_TO_DRAFT";
    else if (external)
      ({ message, step } = {
        message: externalMoneyMessage(status, sent, !!f.externalPending, f),
        step: null,
      });
    else ({ message, step } = { message: MOVE_CLOSED_MESSAGE, step: "VOID_INVOICE" });
    creditOnly = sent && f.livePayments > 0 && !external;
  }
  // Never say "void it" while money that blocks the void is on the invoice (voidInvoice would refuse the next step).
  if (external && (reason === "PAYMENT_RECORDED" || step === "VOID_INVOICE")) {
    message = MOVE_EXTERNAL_PAYMENT_COPY.message;
    step = MOVE_EXTERNAL_PAYMENT_COPY.nextStep;
  }
  const body: InvoiceCustomerMoveRefusalBody = {
    code: API_ERROR_CODES.INVOICE_CUSTOMER_MOVE_REFUSED,
    reason,
    message: other ? `${moveOtherStaysMessage(other.invoiceNumber)} ${message}` : message,
    nextStep: other ? "OPEN_INVOICE" : step,
    ...(external ? { externalPayment: true } : {}),
    ...(external && f.externalPending && reason === "NOT_DRAFT" ? { paymentUncleared: true } : {}),
    ...(external && f.walkInSale && reason === "NOT_DRAFT" && status === InvoiceStatus.PAID
      ? { walkInSale: true }
      : {}),
    ...(reason === "NOT_DRAFT" && f.orderId ? { orderLinked: true } : {}),
    ...(creditOnly ? { creditOnly: true } : {}), // a sent invoice holding only a credit: the void step, not Revert
    ...(saleStep ? { saleStep } : {}),
    ...(reason === "ORDER_LINKED" && detail ? { detail } : {}), // W-1909 PR-2: which rule of the order refused
    ...(reason === "ORDER_LINKED" && detail === "ORDER_STATUS" && f.order
      ? { orderStatus: f.order.status }
      : {}),
    ...(onRoad ? { onRoad: true } : {}), // W-1913 S1: a route order whose stop is not finished
    ...(atStop ? { atStop: true } : {}),
    ...(reason === "ORDER_LINKED" && detail === "OTHER_INVOICE" && f.order?.otherInvoice
      ? { otherInvoice: f.order.otherInvoice }
      : {}),
    ...(other && { otherInvoice: other, otherStatus: status }),
  };
  throw reason === "TARGET_INVALID" ? new BadRequestException(body) : new ConflictException(body);
}

/** True when moving to `target` bills any figure differently: currency, live exemption, or the strict re-total of a CLONE. */
function totalsWouldChange(
  inv: any,
  rows: any[],
  source: { isTaxExempt: boolean; currency: string },
  target: { isTaxExempt: boolean; currency: string },
  invoices: number, // W-3910: of its sale; the order's tax is shared out over them, so one may be a cent off its own lines
): boolean {
  if (source.currency !== target.currency) return true;
  if (!!source.isTaxExempt !== !!target.isTaxExempt) return true;
  // The pricing path (`sumInvoiceTotalsStrict` via editedItemsTotals) over CLONED lines, the target's exemption applied.
  // The clones carry every stored column, so an NSF line keeps its flag; the stored rows are never touched.
  const clones = rows.map((r) => ({ ...r }));
  const t = editedItemsTotals(clones, inv, {}, !!target.isTaxExempt);
  const catTax = (line: { categoryTaxAmount?: unknown }) => line.categoryTaxAmount; // a read, not a write
  const same = (a: unknown, b: unknown) =>
    roundMoney(Number(a ?? 0)) === roundMoney(Number(b ?? 0));
  const cents = inv.orderId ? orderAllocationToleranceCents(invoices) : 0;
  const shared = (a: unknown, b: unknown) => !differsBeyond(a ?? 0, b ?? 0, cents);
  return !(
    same(t.subtotal, inv.subtotal) &&
    shared(t.tax, inv.taxAmount) &&
    same(t.discount, inv.discount) &&
    same(t.shipping, inv.shippingFee) &&
    shared(t.total, inv.total) &&
    rows.every((r, i) => same(catTax(clones[i]), catTax(r)))
  );
}

/**
 * W-1909 Undo: the target is the customer this invoice had before its latest move (that row's `meta.before`). An inactive
 * old customer stays reachable that way, so Undo after a mistaken move always works.
 */
async function isUndoTarget(
  db: any,
  tenantId: string,
  invoiceId: string,
  targetId: string,
): Promise<boolean> {
  const last = await lastCustomerMove(db, tenantId, invoiceId);
  return (
    (last?.meta as { before?: { customerId?: string } } | null)?.before?.customerId === targetId
  );
}

/** A regulated sale of this invoice in a month that has a filing (any status that is filed) or a tobacco report. */
async function hasFiledPeriod(db: any, tenantId: string, invoiceId: string): Promise<boolean> {
  const sales: Array<{ trackedCategoryId: string; periodBucket: string }> =
    await db.regulatedSalesLedger.findMany({
      where: { tenantId, invoiceId, entryType: { in: ["SALE", "REVERSAL"] } },
      select: { trackedCategoryId: true, periodBucket: true },
    });
  const buckets = [...new Set(sales.map((s) => s.periodBucket))];
  for (const bucket of buckets) {
    const categoryIds = [
      ...new Set(sales.filter((s) => s.periodBucket === bucket).map((s) => s.trackedCategoryId)),
    ];
    if (await findFiledPeriod(db, tenantId, categoryIds, bucket)) return true;
    const [year, month] = bucket.split("-").map(Number);
    if (await findGeneratedTobaccoReport(db, tenantId, { year, month })) return true;
  }
  return false;
}

async function readOrderFacts(
  db: any,
  inv: { id: string; orderId: string | null; deliveryBatchId: string | null },
  targetId: string,
  set: MoveSet,
): Promise<MoveOrderFacts | null> {
  if (!inv.orderId) return null;
  const orderId = inv.orderId;
  const o = await db.order.findUnique({
    where: { id: orderId },
    select: {
      status: true,
      customerId: true,
      routeRunId: true,
      routeRunStopId: true,
      fulfillPath: true,
      templateId: true,
      counterSale: true,
      source: true,
      sourceRecorded: true,
      taxRateSource: true,
      createdAt: true, // the order-loader census: every order read selects it
    },
  });
  if (!o) return null;
  // W-3910: one already with the new customer isn't left behind; when the order doesn't move, neither is one with its own.
  const settled = set.order ? [targetId] : [targetId, o.customerId];
  const staying = {
    orderId,
    id: { notIn: set.ids },
    status: { not: InvoiceStatus.VOID },
    ...(set.whole && { customerId: { notIn: settled } }),
  };
  const n = (v: number | null | undefined) => Number(v ?? 0);
  const stop = o.routeRunStopId
    ? await db.routeRunStop.findUnique({
        where: { id: o.routeRunStopId },
        select: { status: true, routeRunId: true },
      })
    : null;
  const batch = inv.deliveryBatchId
    ? await db.deliveryBatch.findUnique({
        where: { id: inv.deliveryBatchId },
        select: { routeRunStopId: true },
      })
    : null;
  return {
    ...o,
    stop: stop
      ? {
          status: stop.status as string,
          runId: stop.routeRunId as string,
          ...(await othersOnStop(db, o.routeRunStopId, orderId)),
        }
      : null,
    otherLiveInvoices: n(await db.invoice.count({ where: staying })),
    otherInvoice: await db.invoice.findFirst({
      where: staying,
      select: { id: true, invoiceNumber: true },
      orderBy: { createdAt: "asc" },
    }),
    returns: n(
      await db.return.count({
        where: { OR: [{ orderId }, { items: { some: { sourceOrderId: orderId } } }] },
      }),
    ),
    orderCreditNotes: n(await db.orderCreditNote.count({ where: { orderId } })),
    transactions: n(await db.transaction.count({ where: { orderId } })),
    openReviews:
      n(await db.changeRequest.count({ where: { orderId, status: "PENDING" } })) +
      n(await db.orderReviewFlag.count({ where: { orderId, resolvedAt: null } })),
    batch:
      inv.deliveryBatchId && batch
        ? {
            routeRunStopId: batch.routeRunStopId ?? null,
            otherInvoices: n(
              await db.invoice.count({
                where: { deliveryBatchId: inv.deliveryBatchId, id: { notIn: set.ids } },
              }),
            ),
          }
        : null,
  };
}

/**
 * The id of the last move when moving to `targetId` exactly reverses it (back to where it left, from where it went).
 * W-1913 P6: on a PAID invoice that is also the last NEW_CUSTOMER move with no payment, refund or write-off row since
 * (it skips Who paid); a non-paid Undo only needs the reversal.
 */
async function exactUndoOf(
  db: any,
  tenantId: string,
  inv: any,
  targetId: string,
  paid: boolean,
): Promise<string | null> {
  const last = await lastCustomerMove(db, tenantId, inv.id);
  const m = last?.meta as {
    before?: { customerId?: string };
    after?: { customerId?: string };
    extra?: { paidBy?: string };
  } | null;
  if (
    (paid && m?.extra?.paidBy !== "NEW_CUSTOMER") ||
    m?.before?.customerId !== targetId ||
    m.after?.customerId !== inv.customerId
  )
    return null;
  if (!paid) return last.id as string;
  const gt = { gt: last.createdAt };
  const pay = { OR: [{ createdAt: gt }, { bouncedAt: gt }, { voidedAt: gt }] };
  const since =
    (await db.invoicePayment.count({ where: { invoiceId: inv.id, ...pay } })) +
    (await db.customerRefund.count({ where: { invoiceId: inv.id, createdAt: gt } })) +
    (await db.invoiceWriteOffEvent.count({ where: { invoiceId: inv.id, createdAt: gt } }));
  return since === 0 ? (last.id as string) : null;
}

/** W-1913 P3/P4: plain facts of the payment rows, any status; card money is never read from `recordedVia` (no writer). */
async function readPaidMoney(
  db: any,
  tenantId: string,
  inv: any,
  set: MoveSet,
): Promise<PaidMoneyFacts> {
  const rows = await db.invoicePayment.findMany({ where: { invoiceId: inv.id } });
  const groups = [...new Set(rows.map((r: any) => r.paymentGroupId).filter(Boolean))] as string[];
  const order = inv.orderId
    ? await db.order.findUnique({
        where: { id: inv.orderId },
        select: { createdAt: true, routeRunId: true, routeRunStopId: true }, // createdAt: the W-989 census
      })
    : null;
  const runRef =
    order?.routeRunId && order.routeRunStopId
      ? `RUN:${order.routeRunId}:STOP:${order.routeRunStopId}`
      : null;
  const any = async (model: string, where: object) => (await db[model].count({ where })) > 0;
  return {
    cardOrOnline: await any("buyerPaymentRequest", {
      tenantId,
      kind: "CARD",
      status: { in: ["SETTLING", "SETTLED"] }, // captured card money only; cancelled, expired and cash approvals are not
      OR: [{ invoiceId: inv.id }, ...(groups.length ? [{ paymentGroupId: { in: groups } }] : [])],
    }),
    groupTouchesOther:
      groups.length > 0 &&
      (await any("invoicePayment", {
        paymentGroupId: { in: groups },
        invoiceId: { notIn: set.ids },
      })),
    excessKept: await any("advancePayment", {
      OR: [
        { sourcePaymentId: { in: rows.map((r: any) => r.id) } },
        ...(runRef ? [{ reference: runRef, sourcePaymentId: null }] : []),
      ],
    }),
    linkedMoney:
      rows.some((r: any) => r.creditNoteId || r.advancePaymentId || r.checkStatus === "BOUNCED") ||
      (await any("customerRefund", { invoiceId: inv.id })) ||
      (await any("invoiceWriteOffEvent", { invoiceId: inv.id })),
  };
}

/** Everything the refusal rule needs, read through `db` (the outer tenant client, or the transaction). */
async function readMoveFacts(
  db: any,
  tenantId: string,
  id: string,
  dto: Pick<ChangeInvoiceCustomerDto, "customerId" | "expectedUpdatedAt" | "paidBy" | "undoOf">,
  actorIsAdmin: boolean,
  set: MoveSet,
) {
  const inv = await db.invoice.findUnique({
    where: { id },
    include: { ...DISCOUNT_SOURCE_SELECT, items: true },
  });
  if (!inv) throw new NotFoundException("Invoice not found");
  const target = await db.customer.findFirst({
    where: { id: dto.customerId },
    select: {
      id: true,
      isTaxExempt: true,
      currency: true,
      supplierOnly: true,
      isWalkIn: true,
      deletedAt: true,
      businessName: true,
      user: { select: { status: true } },
    },
  });
  if (!target) throw new NotFoundException("Customer not found"); // missing, or another business's: never named
  const source = await db.customer.findFirst({
    where: { id: inv.customerId },
    select: { isTaxExempt: true, currency: true, isWalkIn: true },
  });
  const count = (n: number | null | undefined) => Number(n ?? 0);
  const payments: Array<{ method: unknown; amount: unknown; status: string }> =
    // scan-ok: draft-payment-not-void — existence check, not a money sum: a DRAFT payment row still blocks (it may confirm later).
    await db.invoicePayment.findMany({
      where: { invoiceId: id, status: { not: "VOID" } },
      select: { method: true, amount: true, status: true },
    });
  const groupIds: string[] = (
    await db.invoicePayment.findMany({
      where: { invoiceId: id, paymentGroupId: { not: null } },
      select: { paymentGroupId: true },
    })
  ).map((r: { paymentGroupId: string | null }) => r.paymentGroupId as string);
  const sharedReceiptRows = groupIds.length
    ? await db.invoicePayment.count({
        where: {
          paymentGroupId: { in: [...new Set(groupIds)] },
          invoiceId: { notIn: set.ids },
          invoice: { customerId: { not: target.id } },
        },
      })
    : 0;
  // Only a sent invoice can be admitted to the one-step move, so only it pays for the any-status payment read.
  const sent = (REVERTABLE_STATUSES as readonly string[]).includes(inv.status);
  // W-2616 (ruling 10:13Z): on a sale, voided rows no longer block the one step (Revert to draft did that before).
  const saleInvoice =
    !!inv.orderId &&
    (sent || inv.status === InvoiceStatus.PARTIAL || inv.status === InvoiceStatus.PAID) &&
    (await confirmInvoiceLed(db, tenantId));
  const anyPaymentRows =
    payments.length > 0 ||
    (sent &&
      !saleInvoice &&
      actorIsAdmin &&
      count(await db.invoicePayment.count({ where: { invoiceId: id } })) > 0);
  // W-1913: only an admin on a PAID invoice reads the answer and the money (anyone else keeps today's NOT_DRAFT).
  const undoOf =
    inv.status === InvoiceStatus.PAID && actorIsAdmin && !dto.paidBy
      ? await exactUndoOf(db, tenantId, inv, target.id, true)
      : null;
  const paidBy =
    inv.status === InvoiceStatus.PAID && actorIsAdmin
      ? (dto.paidBy ?? (undoOf ? "NEW_CUSTOMER" : null))
      : null;
  const facts: CustomerMoveFacts = {
    actorIsAdmin,
    paidBy,
    undoOf,
    paidMoney: paidBy ? await readPaidMoney(db, tenantId, inv, set) : undefined,
    anyPaymentRows,
    nsfFeeLine: (inv.items as NsfLineFacts[]).some((i) => isNsfLine(i)), // the shared rule, prefix leg included
    expectedUpdatedAt: dto.expectedUpdatedAt,
    updatedAt: inv.updatedAt,
    status: inv.status,
    orderId: inv.orderId ?? null,
    saleInvoice,
    deliveryBatchId: inv.deliveryBatchId ?? null,
    livePayments: payments.length,
    sharedReceiptRows: count(sharedReceiptRows),
    externalPaid: externalPaidOn(payments),
    walkInSale: !!inv.orderId && source?.isWalkIn === true,
    externalPending: externalPaidOn(payments.filter((p) => p.status !== "PAID")) > 0.001,
    creditMemoLinks:
      count(
        await db.creditNote.count({
          where: {
            status: { not: "VOID" },
            OR: [{ invoiceId: id }, { appliedToInvoiceId: id }],
          },
        }),
      ) + count(await db.creditNoteApplyBlock.count({ where: { invoiceId: id } })),
    openPayRequests: count(
      await db.buyerPaymentRequest.count({
        where: {
          tenantId,
          status: { in: [...OPEN_PAY_REQUEST_STATUSES] },
          OR: [{ customerId: inv.customerId }, { invoiceId: id }],
        },
      }),
    ),
    invoiceGroupId: inv.invoiceGroupId ?? null,
    feeForPaymentId: inv.feeForPaymentId ?? null,
    legacyDocumentId: inv.legacyDocumentId ?? null,
    recurringInvoiceId: inv.recurringInvoiceId ?? null,
    estimateLinks: count(await db.estimate.count({ where: { invoiceId: id } })),
    claimedCommission: count(
      await db.commissionAccrual.count({
        where: {
          invoiceId: id,
          OR: [{ claimedAmount: { gt: 0 } }, { adjustments: { some: {} } }],
        },
      }),
    ),
    order: await readOrderFacts(db, inv, target.id, set),
    target: {
      targetExempt: !!target.isTaxExempt,
      sameCustomer: target.id === inv.customerId,
      deleted: target.deletedAt != null,
      supplierOnly: !!target.supplierOnly,
      walkIn: target.isWalkIn === true,
      inactive:
        target.user?.status !== "ACTIVE" &&
        !(await isUndoTarget(db, tenantId, set.ids[0], target.id)),
      name: target.businessName as string,
    },
    totalsWouldChange: false,
    filedPeriod: false,
  };
  // W-1913 PR-B: only a request that NAMES the last move (`undoOf`) and exactly reverses it is an Undo; a plain move back is a normal move.
  if (dto.undoOf) {
    const exact =
      inv.status === InvoiceStatus.PAID
        ? undoOf
        : await exactUndoOf(db, tenantId, inv, target.id, false);
    facts.undoExempt = exact && exact === dto.undoOf ? exact : null;
  }
  // The two reads below only matter once the cheap rules pass; skipping them keeps a refusal cheap (they run again under the lock).
  if (customerMoveRefusal({ ...facts, totalsWouldChange: false, filedPeriod: false }) === null) {
    facts.totalsWouldChange = totalsWouldChange(
      inv,
      inv.items,
      { isTaxExempt: !!source?.isTaxExempt, currency: source?.currency ?? "USD" },
      { isTaxExempt: !!target.isTaxExempt, currency: target.currency ?? "USD" },
      set.ids.length,
    );
    facts.filedPeriod = await hasFiledPeriod(db, tenantId, id);
  }
  return { inv, facts, targetId: target.id as string };
}
type MoveFacts = Awaited<ReturnType<typeof readMoveFacts>>;
type MovingSale = { set: MoveSet; all: MoveFacts[] };

/** W-3910: every invoice of the set with its own facts; on an Undo each takes back its own row of that press. */
async function readMovingSale(
  db: any,
  tenantId: string,
  id: string,
  dto: ChangeInvoiceCustomerDto,
  actorIsAdmin: boolean,
): Promise<MovingSale> {
  const set = await readMoveSet(db, tenantId, id, dto);
  const all = [await readMoveFacts(db, tenantId, id, dto, actorIsAdmin, set)];
  const sale = dto.undoOf ? movedSaleOf(await lastCustomerMove(db, tenantId, id))?.id : null;
  for (const other of set.ids.slice(1)) {
    const last = sale ? await lastCustomerMove(db, tenantId, other) : null;
    const undoOf = sale && movedSaleOf(last)?.id === sale ? last.id : undefined;
    const row = await db.invoice.findUnique({ where: { id: other }, select: { updatedAt: true } });
    // `readMoveSet` compared the tokens of the list, so the row's own one is right here.
    const own = { ...dto, expectedUpdatedAt: row.updatedAt.toISOString(), undoOf };
    all.push(await readMoveFacts(db, tenantId, other, own, actorIsAdmin, set));
  }
  return { set, all };
}

/** All or nothing: the first invoice that can't move refuses for the sale, by its number when it isn't the pressed one. */
function judgeMovingSale({ all }: MovingSale): void {
  for (const { inv, facts } of all) {
    const refused = customerMoveRefusal(facts);
    const { id, invoiceNumber } = inv;
    if (refused)
      refusalError(
        refused,
        inv.status,
        facts,
        inv === all[0].inv ? undefined : { id, invoiceNumber },
      );
  }
}

/**
 * W-1850 PR-1: moves a DRAFT, order-less invoice to another customer (W-1909: or a VOID one,
 * which stays VOID). Nothing money-bearing is written: prices, tax, terms and notes stay as they
 * were set for the old customer (owner Q1) and the move REFUSES when any billed figure would differ
 * at the new customer (`TOTALS_WOULD_CHANGE`). Written: `Invoice.customerId`, the PDF and viewed
 * stamps cleared, each line's MSRP display snapshot re-stamped for the new customer, the commission
 * sync after the write, and one `invoice.customer-changed` audit row, all in one transaction under
 * the invoice's row lock.
 */
@Injectable()
export class InvoiceCustomerMove {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commissionEngine: CommissionEngineService,
    private readonly sellingRestrictions: SellingRestrictionsService,
    private readonly authority: EntitlementAuthority,
    private readonly authGuard: AuthorizationGuardService,
    /** W-1954 A3: the `invoice_change_customer` switch; absent (a spec) reads as on. */
    @Optional() private readonly featureConfig?: FeatureConfigService,
    /** W-1963 C2: read the credit mode so a move that takes the new customer over the limit is recorded (never refused). */
    @Optional() private readonly policies?: PolicyService,
    @Optional() private readonly entitlements?: EntitlementsService,
    @Optional() private readonly gateway?: RouteFlowGateway,
  ) {}

  private readonly logger = new Logger(InvoiceCustomerMove.name);

  async move(id: string, dto: ChangeInvoiceCustomerDto, user: JwtPayload) {
    const tenantId = iGate.tenantId(this.prisma);
    // W-1954 A3: the switch is read first (nothing else is read for a refused request); SUPER_ADMIN and an exact Undo pass.
    await assertChangeCustomerOn(this.featureConfig, tenantId, user, !!dto.undoOf);
    // Fast refusal on the pre-read; the authoritative one is judged on the LOCKED row below.
    const admin = isAdminInTenant(user, this.prisma.getTenantId());
    const sale = await readMovingSale(this.prisma.forTenant(), tenantId, id, dto, admin);
    const pre = sale.all[0];
    // A named Undo that does not exactly reverse the last move is a plain move: the switch judges it again.
    if (dto.undoOf)
      await assertChangeCustomerOn(this.featureConfig, tenantId, user, !!pre.facts.undoExempt);
    // W-1913 PR-B (owner W-1909 ruling): a route order moves for admins only.
    if (pre.facts.order?.routeRunStopId && !admin && user.role !== UserRole.SUPER_ADMIN)
      throw new ForbiddenException("Only an admin can move an order that is on a route.");
    judgeMovingSale(sale);
    const toGo = goodsToGo(pre.facts.order);
    if (toGo && !pre.facts.undoExempt) await this.askLicence(pre.inv.orderId, pre.targetId);
    // W-3910: every line of the sale, and while goods are still to go the order's own: some may be on no invoice yet.
    const lines = [
      ...sale.all.flatMap((m) => m.inv.items),
      ...(toGo ? await this.liveOrderLines(pre.inv.orderId) : []),
    ];
    // The new customer's selling restrictions: the same gate a duplicate runs (its own 409 and acknowledgement).
    const restriction = await this.sellingRestrictions.assertLinesSellable({
      ...iGate.copy(tenantId, pre.targetId, lines, user, dto, {
        // The order says how its goods will change hands, and how a VOID invoice is unvoided (unvoidParams). Once they are
        // delivered the move asks only what it always asked: the customer's own default.
        fulfilmentKind:
          pre.inv.orderId &&
          (pre.inv.status === InvoiceStatus.VOID || pre.facts.order?.status !== "DELIVERED")
            ? await orderFulfilmentKind(this.prisma.forTenant(), pre.inv.orderId)
            : await defaultSaleFulfilmentKind(this.prisma, tenantId, pre.targetId),
      }),
      channel: "STAFF",
    });
    const creditCheck = await resolveCreditModeIfWired(
      {
        prisma: this.prisma,
        entitlements: this.entitlements,
        logger: this.logger,
        policies: this.policies,
      },
      tenantId,
    );
    const write = (tx: any) =>
      this.writeMove(tx, tenantId, id, dto, user, sale, restriction, creditCheck);
    // W-1913 PR-B: the response carries the id of the move it just wrote (`customerMoveId`), which Undo names as `undoOf`.
    const withMoveId = async ({
      runId,
      ...moved
    }: Awaited<ReturnType<InvoiceCustomerMove["writeMove"]>>) => {
      if (runId && this.gateway)
        await new RouteRealtime(this.prisma, this.gateway, this.logger).runProgress(runId);
      return {
        ...moved,
        customerMoveId:
          (
            (await lastCustomerMove(this.prisma.forTenant(), tenantId, id)) as {
              id?: string;
            } | null
          )?.id ?? null,
      };
    };
    if (!pre.inv.orderId) return withMoveId(await this.prisma.tenantTransaction(write));
    // W-1854: an order-linked move changes the order's owner too. THE ONE LOCK ORDER (db-locks.ts ROW_LOCK_ORDER): the
    // customer-level `order-merge` advisories of both customers (sorted by withAdvisoryLocks), then in the tx both
    // customers' returns locks in key order (a return reads its customer before the Order lock), then Order > Invoice.
    const rows = [pre.inv.customerId, pre.targetId]
      .map((customerId) => ({ customerId, tenantId: (pre.inv.tenantId as string | null) ?? null }))
      .sort((x, y) => (returnCustomerLockKey(x) < returnCustomerLockKey(y) ? -1 : 1));
    return withMoveId(
      await withAdvisoryLocks(
        { family: "order-merge", keys: [pre.inv.customerId, pre.targetId], waitMs: 10_000 },
        () =>
          retryRouteTx("invoices.changeCustomer", () =>
            this.prisma.tenantTransaction(async (tx: any) => {
              for (const row of rows) await lockReturnCustomer(tx, row);
              return write(tx);
            }),
          ),
      ),
    );
  }

  /** The licence question of a new order (409 REGULATED_AUTH_REQUIRED: add it, or take responsibility), for this order. */
  private async askLicence(orderId: string, customerId: string) {
    const items = await this.liveOrderLines(orderId);
    const lines = items.map((i) => ({
      trackedCategoryId: i.trackedCategoryId ?? i.product?.trackedCategoryId ?? null,
    }));
    await this.authGuard.assertAuthorizedOrThrow({ customerId, lines, orderId });
  }

  private liveOrderLines(orderId: string) {
    return this.prisma.forTenant().orderItem.findMany({
      where: { orderId, status: { not: "CANCELLED" } },
      select: {
        id: true,
        productId: true,
        trackedCategoryId: true,
        product: { select: { trackedCategoryId: true } },
      },
    });
  }

  private async writeMove(
    tx: any,
    tenantId: string,
    id: string,
    dto: ChangeInvoiceCustomerDto,
    user: JwtPayload,
    { set, all: [pre] }: MovingSale,
    restriction: iGate.Decision | undefined,
    creditCheck?: ResolvedCreditMode,
  ) {
    {
      const was = pre.facts.order;
      const undone =
        pre.facts.undoOf || pre.facts.undoExempt
          ? (await lastCustomerMove(tx, tenantId, id))?.meta?.extra
          : null;
      const back: RunPlace | null = undone?.run ? JSON.parse(undone.run) : null;
      const runId = was?.stop?.runId ?? was?.routeRunId ?? back?.runId;
      // W-3620: orders, then stops (SA-706f), before the invoice, so a driver who starts or closes a stop is waited for.
      if (was && runId) await lockMoveRun(tx, pre.inv.orderId, was.routeRunStopId, runId);
      // The row lock comes first among the row locks (the Order, then the Invoice, when the invoice has an order).
      // W-3910: all of the sale's invoices in one statement, as the payment writers lock them.
      if (pre.inv.orderId) await withOrderBillingLock(tx, tenantId, pre.inv.orderId);
      const locked = await lockInvoiceRow(tx, id, pre.inv.orderId ?? null);
      if (!locked) throw new NotFoundException("Invoice not found");
      const sale = await readMovingSale(tx, tenantId, id, dto, pre.facts.actorIsAdmin);
      const now = sale.all[0];
      const late = now.facts.order?.status;
      // A move or a relink that landed between the pre-read and the locks: the pre-read judged another invoice.
      if (
        sale.set.ids.join() !== set.ids.join() ||
        now.inv.orderId !== pre.inv.orderId ||
        now.inv.customerId !== pre.inv.customerId ||
        (now.facts.order?.customerId ?? null) !== (pre.facts.order?.customerId ?? null) ||
        (goodsToGo(now.facts.order) && !goodsToGo(pre.facts.order)) || // became a sale meanwhile: the licence wasn't asked
        (now.facts.order?.routeRunId ?? null) !== (was?.routeRunId ?? null) ||
        (now.facts.order?.routeRunStopId ?? null) !== (was?.routeRunStopId ?? null) ||
        (was?.stop && late !== was.status && DELIVERED_STATUSES.some((d) => d === late)) // the driver finished first
      )
        throw changedMeanwhile();
      judgeMovingSale(sale);
      // W-1963 C2: the new customer's exposure BEFORE any write below (nothing is read when the mode does not act).
      const creditBefore = await creditBeforeMove("order.rehome", tx, creditCheck, now.targetId);
      // W-1909 PR-3: each sent invoice admitted above is un-issued first, under the same row lock, so the writes below see a
      // DRAFT. One transaction: any later refusal or failure leaves it SENT. Its sync is the single one below.
      for (const { inv, facts } of sale.all)
        if (oneStepAdmits(facts)) await returnToDraftInTx(tx, inv.id, auditActorOf(user));
      const fromCustomerId: string = now.inv.customerId;
      const orderId: string | null = set.order ? now.inv.orderId : null;
      if (orderId) {
        await tx.order.update({
          where: { id: orderId },
          data: {
            customerId: now.targetId,
            // W-3620: else the new customer's next order is added to this one, and Undo can't part them.
            skipAutoMerge: now.facts.order?.status !== "DELIVERED" ? true : undefined,
          },
        });
        await writeAuditEvent(tx, {
          tenantId,
          action: "order.customer-moved",
          entity: { type: "Order", id: orderId },
          actor: auditActorOf(user),
          before: { customerId: fromCustomerId },
          after: { customerId: now.targetId },
          refs: [],
        });
      }
      const undelivered = !!now.inv.orderId && now.facts.order?.status !== "DELIVERED";
      const stays = !!now.facts.order && keepsStop(now.facts.order);
      const ride =
        orderId && !stays && runId
          ? await moveOnRun(tx, { id: orderId, ...now.facts.order! }, now.targetId, runId, back)
          : null;
      if (orderId && stays) await this.moveStop(tx, tenantId, now, dto, user, fromCustomerId);
      const extra = {
        ...(now.inv.orderId && {
          sale: JSON.stringify({ id: randomUUID(), invoices: set.ids, order: set.order }),
        }),
        ...(ride?.left && { run: JSON.stringify(ride.left) }),
      };
      const moved: any[] = [];
      for (const { inv, facts } of sale.all) {
        // W-3703: the old customer's address block is not the new one's (W-1909 G); an exact Undo brings back what the
        // undone move, the last one, wrote down.
        const undoOf = facts.undoOf ?? facts.undoExempt;
        const written = undoOf && (await lastCustomerMove(tx, tenantId, inv.id))?.meta?.extra;
        const { billTo, shipTo } = JSON.parse(written?.addresses ?? "{}");
        moved.push(
          await tx.invoice.update({
            where: {
              id: inv.id,
              status: { in: [InvoiceStatus.DRAFT, InvoiceStatus.VOID, InvoiceStatus.PAID] },
            },
            data: {
              customerId: now.targetId,
              pdfUrl: null,
              viewedAt: null,
              billTo: billTo ?? Prisma.DbNull,
              shipTo: shipTo ?? Prisma.DbNull,
            },
            include: { customer: { select: { id: true, businessName: true } } },
          }),
        );
        if (inv.orderId && inv.deliveryBatchId) {
          await tx.deliveryBatch.update({
            where: { id: inv.deliveryBatchId },
            data: { customerId: now.targetId },
          });
        }
        // W-1909 D3: a VOID invoice's lines hold stamps judged for the OLD customer, and unvoid counts held stamps as coverage
        // (sticky). Cleared here, so only the mover's own acknowledgement below survives and unvoid judges the rest live.
        if (inv.status === InvoiceStatus.VOID || undelivered) {
          await tx.invoiceItem.updateMany({
            where: { invoiceId: inv.id },
            data: { ...CLEARED_OVERRIDE_STAMP },
          });
        }
        await restriction?.stamp(tx, inv.id); // row 510: the staff override of a restricted line, as a duplicate stamps its copy
        await this.restampMsrp(tx, now.targetId, inv.items);
        // An unclaimed accrual row keeps the customer it was stamped with (the sync only re-targets its money), so the
        // stamp follows the invoice; a claimed or adjusted one refused the move above (COMMISSION_CLAIMED).
        await tx.commissionAccrual.updateMany({
          where: { invoiceId: inv.id },
          data: { customerId: now.targetId },
        });
        await this.commissionEngine.syncInvoiceCommissionSafe(inv.id, tx); // AFTER the write: the sync reads the new customer
        await writeAuditEvent(tx, {
          tenantId,
          action: "invoice.customer-changed",
          entity: { type: "invoice", id: inv.id },
          actor: auditActorOf(user),
          before: { customerId: fromCustomerId },
          after: { customerId: now.targetId },
          reason: moveReason(now.facts, dto.reason),
          extra: {
            lines: movedLines(inv.items),
            ...((inv.billTo || inv.shipTo) && {
              addresses: JSON.stringify({ billTo: inv.billTo, shipTo: inv.shipTo }),
            }),
            ...extra,
            // W-1913: a PAID invoice moves in place; no payment, advance or ledger row is written.
            ...(undoOf ? { undoOf } : paidAdmits(facts) && { paidBy: facts.paidBy }),
          },
          refs: [
            { type: "Invoice", id: inv.id, label: inv.invoiceNumber },
            { type: "Customer", id: fromCustomerId },
            { type: "Customer", id: now.targetId },
          ],
        });
      }
      // W-3620: delivery bills from the order's lines, so they carry what was said for the new customer, not for the old one.
      if (orderId && undelivered) {
        // CLEARED_OVERRIDE_STAMP, column by column: the order-line pins read the names.
        await tx.orderItem.updateMany({
          where: { orderId },
          data: {
            restrictionOverrideReason: null,
            restrictionOverrideBy: null,
            restrictionOverrideAt: null,
            restrictionOverrideRuleIds: [],
          },
        });
        await stampRestrictionOverrides(tx, restriction, {
          model: "orderItem",
          parentId: orderId,
          documentType: "ORDER",
          tenantId,
          by: user.sub,
          impersonatedBy: user.impersonatedBy ?? null,
        });
      }
      // W-1963 C2 (a correction: the move always lands): recorded only when it really added exposure and the customer is over.
      if (creditCheck)
        await judgeCreditMove(
          "order.rehome",
          { db: tx, check: creditCheck, logger: this.logger, tenantId, record: true },
          creditBefore,
          {
            customerId: now.targetId,
            ref: now.targetId,
            entity: now.inv.orderId
              ? { type: "Order", id: now.inv.orderId }
              : { type: "Invoice", id },
            principal: user,
          },
        );
      return { ...moved[0], needsStop: ride?.needsStop ?? false, runId: ride ? runId : undefined };
    }
  }

  /**
   * W-1913 PR-B S2/S4: the run's stop follows its only order (a no-op for an order with no stop). Nothing captured at the
   * door is written, and the recurring RouteStop never is. The audit row is what the stop writers read (moved-stop-guard.ts).
   */
  private async moveStop(
    tx: any,
    tenantId: string,
    now: Awaited<ReturnType<typeof readMoveFacts>>,
    dto: ChangeInvoiceCustomerDto,
    user: JwtPayload,
    fromCustomerId: string,
  ) {
    const stopId = now.facts.order?.routeRunStopId ?? null;
    if (!now.inv.orderId || !stopId) return;
    await tx.routeRunStop.update({ where: { id: stopId }, data: { customerId: now.targetId } });
    await writeAuditEvent(tx, {
      tenantId,
      action: "route-stop.customer-moved",
      entity: { type: "route-stop", id: stopId },
      actor: auditActorOf(user),
      before: { customerId: fromCustomerId },
      after: { customerId: now.targetId },
      reason: moveReason(now.facts, dto.reason),
      ...(now.facts.undoExempt ? { extra: { undoOf: now.facts.undoExempt } } : {}),
      refs: [
        { type: "Order", id: now.inv.orderId },
        { type: "Invoice", id: now.inv.id, label: now.inv.invoiceNumber },
      ],
    });
  }

  /** MSRP is a display snapshot (customer override, else the product's): re-resolved for the new customer, never billed. */
  private async restampMsrp(tx: any, customerId: string, items: any[]) {
    const lines = items.map((i) => ({
      id: i.id as string,
      productId: i.productId as string | null,
      unitLabel: i.unitLabel as string | null,
      msrp: i.msrp != null ? Number(i.msrp) : null,
    }));
    await stampMsrpSnapshots(this.prisma, this.authority, tx, customerId, lines);
    for (const [i, line] of lines.entries()) {
      const before = items[i].msrp != null ? Number(items[i].msrp) : null;
      if (line.msrp !== before) {
        await tx.invoiceItem.update({ where: { id: line.id }, data: { msrp: line.msrp } });
      }
    }
  }
}
