import { ConflictException, ForbiddenException, HttpException } from "@nestjs/common";
import { InvoiceStatus, UserRole } from "@prisma/client";
import type {
  InvoiceLeftAsIs,
  UpdateFromOrderDryRunResult,
  UpdateFromOrderInvoiceBlock,
} from "@routeflow/types";
import {
  BLOCKING_PAYMENT,
  CASH_METHOD_FILTER,
  OVERPAID_EPSILON,
  roundMoney,
} from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { roundQty } from "../common/invoiced-sales";
import { sameAxis } from "../invoices/kept-invoice-lines";
import {
  belowCreditedMessage,
  creditByLineOf,
  creditRefusalOf,
  cutsOf,
} from "../invoices/invoice-edit-policy";
import { assertEditReachesInvoices, isOutOfStepRefusal } from "../invoices/invoice-order-match";
import type { UpdateFromOrderService } from "../invoices/update-from-order";
import type { RestatedSiblings, SiblingPlan } from "../invoices/update-from-order-siblings";
import { notAllowed } from "../invoices/update-from-order-refusal";
import { relinkExactPairs } from "../invoices/invoice-line-relink";
import { withOrderBillingLock } from "../invoices/order-billing-lock";
import { writtenOffInvoiceOf } from "../invoices/written-off-rule";
import { partDraftsFollow } from "../invoices/split-draft-reconcile";
import { heldBody, planExcessMoveInTx, type ExcessMoves } from "../invoices/excess-to-credit";
import { isFullyBilled, shouldSkipInPlaceResync } from "./merge-idempotency";
import { heldLinesOf } from "./order-edit-restrictions";
import {
  CORRECT_OVERPAY_MESSAGE,
  UNPROJECTED_ADDING_MESSAGE,
  UNPROJECTED_CUTTING_MESSAGE,
  fill,
  lockedCopy,
} from "./delivered-line-copy";

/**
 * SA-763r P-3 (M4 + M5): an order edit can never create an overpayment, judged PER INVOICE under the invoice
 * locks, at the TAIL of the edit transaction (after the order's subtotal, tax and shipping fee are written, so
 * the projection reads the in-tx order row). A refusal rolls the whole edit back (nothing written).
 *
 *  1. Lock: the Order row (the edit already holds it), then the order's invoices FOR UPDATE id-sorted
 *     (SA-760 R-1). `recordPayment` / `recordStandalonePayment` take the same rows, so a concurrent payment
 *     waits; either the edit sees it (409) or it commits first and the payment's own capacity check applies.
 *  2. Project each live invoice's post-edit total with the writers' own planners (`projectEditedInvoiceTotals`:
 *     the re-sync builder in plan mode, plus the DRAFT partials the price-follow would re-price), so the NSF
 *     fee lines, the per-invoice discount and the shipping fee are all in the figure.
 *  3. Count EXTERNAL payments only: not CREDIT_NOTE / ADVANCE (those are re-settled right after by the credit
 *     sync), but including in-flight DRAFT / PENDING checks (the same set the capacity check counts), so a
 *     pending check that later clears can never overpay.
 *  4. paid > projectedTotal + OVERPAID_EPSILON (half a cent) on any invoice: 409 ORDER_EDIT_WOULD_OVERPAY, body
 *     {invoiceId, paid, projectedTotal, excess}. Increases are always allowed.
 *
 * Refuse-then-return: a cut after hand-over means goods came back, so a Return records the restock and the
 * refund / store credit; the edit never turns into an unrecorded overpayment.
 */
export interface OverpayJudgeScope {
  /** A post-delivery edit whose invoices the in-place re-sync will restate (not `skipInPlaceResync`). */
  resync: boolean;
  /** A staff edit whose DRAFT partials the price-follow will re-price. */
  partials: boolean;
  /** W-2635: the pre-delivery reconcile's own plan (the credit floor asks it). */
  draft?: boolean;
  /** SA-956: the Order row's total before this edit wrote, read in-tx under the Order lock (the fallback judges a CUT only). */
  priorOrderTotal?: number;
  /**
   * SA-1506 PR-1a (B6): the edit is routed in place BY A HELD LIVE DELIVERED LINE (a reopened order), or carries a
   * CORRECT entry. Then a live invoice the projection cannot reach (a manual line, lost provenance) is a 409 inside
   * this transaction: the restatement bails after commit otherwise, with stock already moved.
   */
  requireFullProjection?: boolean;
  /** SA-1506 PR-1a: the words of the overpay refusal when an admin correction is the edit (SA-C change 3). */
  overpayMessage?: string;
  /** W-1900: a staff correction or sale edit that restates in its own tx may move an excess to customer credit instead of refusing. */
  excessToCredit?: ExcessMoves;
  /** W-2783: invoices "Update from order" judged on their stored rows and restated already; nothing rewrites them again. */
  judged?: ReadonlySet<string>;
}

const OVERPAY_MESSAGE =
  "This change would leave an invoice paid beyond its new total. If the goods came back, " +
  "record a return instead of cutting the order.";

/** B1595: `lines` = the rows the re-sync would write; absent for a DRAFT partial. */
type Projected = { invoiceId: string; projectedTotal: number; lines?: OrderLine[] };

export async function assertEditCannotOverpay(
  deps: {
    invoices: {
      projectEditedInvoiceTotals(
        tx: any,
        orderId: string,
        scope: OverpayJudgeScope,
      ): Promise<Projected[]>;
    };
    tenantId: string | null;
  },
  tx: any,
  orderId: string,
  scope: OverpayJudgeScope,
): Promise<Projected[]> {
  // B1595: returns the projection, so the credit floor judges the very rows this judge did
  if (!scope.resync && !scope.partials) return []; // nothing is restated: nothing can become overpaid
  if (typeof deps.invoices?.projectEditedInvoiceTotals !== "function")
    throw new Error(
      "assertEditCannotOverpay: the invoices dependency has no projectEditedInvoiceTotals. OrdersService must be " +
        "built with the real InvoicesService (Nest DI does) or a complete fake (orders/testing/invoice-edit-stubs.ts).",
    );
  await withOrderBillingLock(tx, deps.tenantId, orderId);
  const projected = (await deps.invoices.projectEditedInvoiceTotals(tx, orderId, scope)).filter(
    (p) => !scope.judged?.has(p.invoiceId),
  );
  if (scope.resync && !scope.judged)
    await assertOrderTotalCoversUnprojected(tx, orderId, projected, scope.priorOrderTotal, scope);
  if (projected.length === 0) return projected;
  const payments: Array<{ invoiceId: string; amount: unknown }> = await tx.invoicePayment.findMany({
    where: {
      invoiceId: { in: projected.map((p) => p.invoiceId) },
      ...BLOCKING_PAYMENT, // PAID + the in-flight DRAFT / PENDING
      method: CASH_METHOD_FILTER, // external only: not CREDIT_NOTE / ADVANCE
    },
    select: { invoiceId: true, amount: true },
  });
  const paidBy = new Map<string, number>();
  for (const p of payments)
    paidBy.set(p.invoiceId, (paidBy.get(p.invoiceId) ?? 0) + Number(p.amount));
  for (const p of [...projected].sort((a, b) => (a.invoiceId < b.invoiceId ? -1 : 1))) {
    const paid = roundMoney(paidBy.get(p.invoiceId) ?? 0);
    const projectedTotal = roundMoney(p.projectedTotal);
    if (paid > projectedTotal + OVERPAID_EPSILON) {
      const body = {
        code: API_ERROR_CODES.ORDER_EDIT_WOULD_OVERPAY,
        message: scope.overpayMessage ?? OVERPAY_MESSAGE,
        invoiceId: p.invoiceId,
        paid,
        projectedTotal,
        excess: roundMoney(paid - projectedTotal),
      };
      const plan =
        scope.excessToCredit &&
        (await planExcessMoveInTx(tx, { invoiceId: p.invoiceId, paid, projectedTotal }));
      if (plan && "rowId" in plan) {
        // W-1900: collected, not refused; the restate runs it, or `ended` throws this body
        scope.excessToCredit!.pending.push({
          invoiceId: p.invoiceId,
          rowId: plan.rowId,
          excess: body.excess,
          body,
        });
        continue;
      }
      throw new ConflictException(plan ? heldBody(body, plan.heldBy) : body);
    }
  }
  return projected;
}

/**
 * SA-1506 PR-1a (B6), widened by B1607: an edit the in-place re-sync will restate never rewrites a WRITTEN_OFF invoice,
 * whatever routed it in place (status, the carrier or a held delivered line) and for every role. OrdersService calls it
 * under the Order lock (a write-off takes that row first: invoice-send-guard.ts `lockInvoiceRow`), before any write.
 * The rule and its read are invoices/written-off-rule.ts (`firstWrittenOff`, `writtenOffInvoiceOf`).
 */
export async function assertNoWrittenOffInvoice(
  tx: any,
  orderId: string,
  /**
   * The edit CHANGES a held delivered line the decider locked as WRITTEN_OFF (mode 9; `entryTouchesLine`): that line's
   * own answer keeps its code (LINE_ALREADY_DELIVERED, SA-1506 case 11), which master gave later in the write loop. A
   * note-only restatement of it keeps master's order-level code. Same sentence either way.
   */
  namesLockedLine = false,
): Promise<void> {
  const off = await writtenOffInvoiceOf(tx, orderId);
  if (off)
    throw new ConflictException({
      code: namesLockedLine
        ? API_ERROR_CODES.LINE_ALREADY_DELIVERED
        : API_ERROR_CODES.INVOICE_ALREADY_WRITTEN_OFF,
      message: lockedCopy("WRITTEN_OFF", { invoiceNumber: off.invoiceNumber }),
    });
}

/**
 * W-871 (SA-948 §2 MUST 2, amended by SA-956 Fix 1): fail closed, but only on a CUT. A re-sync that restates the invoices
 * projects EVERY live invoice (`loadResyncInputs` pairs them all) or none (an unclean partition: a manual line, a line
 * whose provenance was lost); "none" never means "nothing to judge". When a live invoice carrying external money is
 * missing from the projection, the new in-tx ORDER total stands in, and the edit is refused only when it LOWERED the
 * order total (new < prior - half a cent) AND the external money across the order's live invoices exceeds the new
 * total by more than half a cent. An increase, or an edit that leaves the total, always passes: the invoice holds
 * invoice-only lines (a manual charge, an NSF fee) that `order.total` never does, so "paid > order total" alone
 * would refuse them. Reads rows the billing lock holds.
 */
async function assertOrderTotalCoversUnprojected(
  tx: any,
  orderId: string,
  projected: ReadonlyArray<{ invoiceId: string }>,
  priorOrderTotal: number | undefined,
  scope: Pick<OverpayJudgeScope, "requireFullProjection" | "overpayMessage"> = {},
): Promise<void> {
  const live: Array<{ id: string; invoiceNumber?: string }> = await tx.invoice.findMany({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    select: { id: true, invoiceNumber: true },
    orderBy: { id: "asc" },
  });
  const covered = new Set(projected.map((p) => p.invoiceId));
  if (live.every((i) => covered.has(i.id))) return;
  if (scope.requireFullProjection) {
    // SA-1415 table: the sentence follows the direction of the edit (adding vs cutting what is billed).
    const now = await tx.order.findUnique({ where: { id: orderId }, select: { total: true } });
    const adding =
      priorOrderTotal != null &&
      Number.isFinite(priorOrderTotal) &&
      roundMoney(Number(now?.total ?? 0)) > priorOrderTotal + OVERPAID_EPSILON;
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW,
      message: fill(adding ? UNPROJECTED_ADDING_MESSAGE : UNPROJECTED_CUTTING_MESSAGE, {
        invoiceNumber: live.find((i) => !covered.has(i.id))?.invoiceNumber,
      }),
    });
  }
  const payments: Array<{ invoiceId: string; amount: unknown }> = await tx.invoicePayment.findMany({
    where: {
      invoiceId: { in: live.map((i) => i.id) },
      ...BLOCKING_PAYMENT,
      method: CASH_METHOD_FILTER,
    },
    select: { invoiceId: true, amount: true },
  });
  const paid = roundMoney(payments.reduce((sum, p) => sum + Number(p.amount), 0));
  if (paid === 0) return;
  const order = await tx.order.findUnique({ where: { id: orderId }, select: { total: true } });
  const projectedTotal = roundMoney(Number(order?.total ?? 0));
  // Only a CUT is judged. An unreadable prior total (not finite) is treated as a cut: fail closed.
  const prior = priorOrderTotal;
  const isCut =
    prior == null || !Number.isFinite(prior) || projectedTotal < prior - OVERPAID_EPSILON;
  if (isCut && paid > projectedTotal + OVERPAID_EPSILON) {
    const uncovered = live.find(
      (i) => !covered.has(i.id) && payments.some((p) => p.invoiceId === i.id),
    );
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_EDIT_WOULD_OVERPAY,
      message: scope.overpayMessage ?? OVERPAY_MESSAGE,
      invoiceId: (uncovered ?? live[0]).id,
      paid,
      projectedTotal,
      excess: roundMoney(paid - projectedTotal),
    });
  }
}

/**
 * updateOrderItems' tail call: derive the judge's scope from the edit and run it. `skipInPlaceResync` is
 * computed from the in-tx HELD lines (read under the Order lock, before any write), never the pre-lock snapshot:
 * a partially-invoiced DELIVERED order's issued invoices are not restated, so only its DRAFT partials (a staff
 * edit's price changes) can be affected. Returns that skip decision for the post-commit re-sync routing.
 */
export async function judgeEditTail(
  deps: Parameters<typeof assertEditCannotOverpay>[0],
  tx: any,
  orderId: string,
  edit: EditTailInput,
): Promise<boolean> {
  const iu = edit.invoiceUpdate;
  if (!iu?.block) return judgeTail(deps, tx, orderId, edit);
  // B1659 C1b / SR-4 (1): the R-1 locks first, THEN the one builder writes the invoice on THIS tx; its back-sync is
  // `recomputeOrderFromInvoices(orderId, tx)`, which skips the advisory (no advisory or recompute lock in the edit tx).
  await withOrderBillingLock(tx, deps.tenantId, orderId);
  // W-2601: the builder rewrites the draft's fee; the credit floor compares with what each invoice held before
  const feesBefore = new Map<string, unknown>(
    (
      await tx.invoice.findMany({ where: { orderId }, select: { id: true, shippingFee: true } })
    ).map((i: { id: string; shippingFee: unknown }) => [i.id, i.shippingFee]),
  );
  const dry = iu.block.dryRun === true;
  const done = await iu.svc.inEdit(
    tx,
    orderId,
    iu.block,
    iu.actor,
    judgeSibling(deps, tx, orderId, edit),
    iu.versioned,
  );
  // The reach rule reads the lines as they are now, after the invoice was brought in step with them.
  const heldItems = await tx.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    select: { id: true, qty: true, invoicedQty: true },
  });
  // B1595: the credit floor still judges the lines as they stood BEFORE the edit (`preEdit`), not the re-read above
  const rest = {
    ...edit,
    heldItems,
    preEdit: edit.heldItems,
    feesBefore,
    excessToCredit: undefined,
    judged: done.siblings?.ids,
    leftBehind: done.siblings?.others.some((o) => o.staysAsIs),
  }; // W-1900: "Update from order" keeps the refusal
  if (!dry) {
    await judgeTail(deps, tx, orderId, rest);
    if (done.blocked) throw notAllowed(done.blocked);
    edit.markRestated?.(done.siblings ?? undefined, done.changed, done.orderTotalChangedTo); // the invoice was restated in this tx (restatedInTx): no post-commit resync or price follow
    return true;
  }
  // Amendment 4: the full path, then always roll back; the 200 body names the code a real save would get.
  let wouldRefuse: UpdateFromOrderDryRunResult["wouldRefuse"] = done.wouldRefuse;
  if (!wouldRefuse)
    await judgeTail(deps, tx, orderId, rest)
      .then(() => edit.checkParts?.(tx, done.siblings?.ids))
      .catch((e) => {
        if (!(wouldRefuse = codeOf(e))) throw e;
      });
  if (done.blocked) wouldRefuse ??= API_ERROR_CODES.UPDATE_FROM_ORDER_NOT_ALLOWED;
  throw new EditDryRun({ dryRun: true, invoicePreview: done.preview, wouldRefuse });
}

const codeOf = (e: unknown) =>
  ((e instanceof HttpException && (e.getResponse() as { code?: string })?.code) ||
    null) as UpdateFromOrderDryRunResult["wouldRefuse"];

/**
 * W-2783: another invoice of the sale, judged by the two rules every order edit meets (money received, credit taken) on
 * its stored rows against what "Update from order" would write. A no leaves that invoice as it is, never the save.
 */
const judgeSibling = (
  deps: Parameters<typeof assertEditCannotOverpay>[0],
  tx: any,
  orderId: string,
  edit: EditTailInput,
) => ({
  held: edit.heldItems,
  judge: async (plan: SiblingPlan): Promise<void> => {
    const invoices = { projectEditedInvoiceTotals: async () => [plan] };
    const projected = await assertEditCannotOverpay({ ...deps, invoices }, tx, orderId, {
      resync: false,
      partials: true,
    });
    await assertNoCutBelowCredit(tx, deps.tenantId, orderId, {
      projected,
      held: edit.heldItems,
      postDelivery: true, // only this invoice is rewritten here
      locked: true,
      staffEdit: true,
      judges: (id) => id === plan.invoiceId,
    });
  },
});

/** The dry run's answer travels as this error: thrown at the tail, it rolls the edit back; the controller returns 200. */
export class EditDryRun extends Error {
  constructor(readonly result: UpdateFromOrderDryRunResult) {
    super("order edit dry run");
  }
}

/** B1659 C1b: what the edit hands the tail about "Update from order": the builder, the actor and the block, if any. */
export interface EditInvoiceUpdate {
  svc: UpdateFromOrderService;
  actor: string | null;
  block?: UpdateFromOrderInvoiceBlock;
  versioned?: boolean; // W-2783: the save names the order's revision, which `assertRevisionCurrent` compares
}

/** The staff-only gate and the wiring in one call; `svc` is missing only in a hand-built service (fail closed). */
export function invoiceUpdateOf(
  dto: { invoiceUpdate?: unknown; expectedRevisionNumber?: number },
  svc: UpdateFromOrderService | undefined,
  user?: { sub?: string; role?: string },
): EditInvoiceUpdate | undefined {
  if (!dto.invoiceUpdate) return svc && { svc, actor: user?.sub ?? null };
  if (user?.role !== UserRole.OPERATOR && user?.role !== UserRole.TENANT_ADMIN)
    throw new ForbiddenException("Only staff can update an invoice with an order edit.");
  if (!svc) throw new Error("invoiceUpdate needs the UpdateFromOrderService (Nest DI provides it)");
  return {
    svc,
    actor: user.sub ?? null,
    block: dto.invoiceUpdate as UpdateFromOrderInvoiceBlock,
    versioned: dto.expectedRevisionNumber != null,
  };
}

/** Amendment 3: a staff edit the reach rule refuses carries the plan of the edited lines (built here, rolled back). */
async function refusalWithPlan(
  e: unknown,
  deps: Parameters<typeof assertEditCannotOverpay>[0],
  tx: any,
  orderId: string,
  edit: EditTailInput,
) {
  const iu = edit.invoiceUpdate;
  const staff = edit.role === UserRole.OPERATOR || edit.role === UserRole.TENANT_ADMIN;
  const body = isOutOfStepRefusal(e) ? ((e as ConflictException).getResponse() as any) : null;
  if (!iu || iu.block || !staff || !body?.invoiceId || body.nextStep !== "UPDATE_FROM_ORDER")
    return e;
  try {
    return new ConflictException({
      ...body,
      invoicePreview: await iu.svc.refusalPlan(
        tx,
        orderId,
        body.invoiceId,
        judgeSibling(deps, tx, orderId, edit),
      ),
    });
  } catch {
    return e; // the refusal itself still stands without a plan
  }
}

export type EditTailInput = {
  heldItems: ReadonlyArray<OrderLine & { invoicedQty?: unknown }>;
  /** B1595: the order's lines before the edit wrote, when `heldItems` was re-read after the combined write. */
  preEdit?: ReadonlyArray<OrderLine>;
  feesBefore?: ReadonlyMap<string, unknown>; // W-2601: each invoice's fee before "Update from order"
  postDeliveryEdit: boolean;
  role: string | undefined;
  /** SA-956: the Order's total before the edit wrote (read by `lockEditedOrder`). */
  priorOrderTotal?: number;
  /** SA-1506 PR-1a (B4/B6): routed in place by a held live delivered line, not by status or the carrier. */
  routedByHeldLines?: boolean;
  /** SA-1506 PR-1a: the edit carries a CORRECT entry. */
  hasCorrectEntry?: boolean;
  /** B1659 C1b: the builder for the combined write, the refusal plan and the dry run. */
  invoiceUpdate?: EditInvoiceUpdate;
  /** B1659 C1b: set once the invoice was restated in this tx, so the post-commit resync and price follow are skipped. */
  markRestated?: (
    siblings?: RestatedSiblings,
    changed?: InvoiceLeftAsIs[],
    orderTotalChangedTo?: number,
  ) => void;
  judged?: OverpayJudgeScope["judged"]; // W-2783
  leftBehind?: boolean; // W-2783: an invoice of the sale stays as it is, and the save's answer names it
  /** B1593 (R4): an invoice-led sale correction (PATCH /invoices/:id), restated in this tx delivered or not. */
  sale?: boolean;
  /** W-2667: called before delivery when the held lines read as not partly billed; the after-save sync needs it. */
  markFullyBilled?: () => void;
  /** W-2646: the part check the real save runs after this judge; the dry run asks it before it stops. */
  checkParts?: (tx: any, handled?: ReadonlySet<string>) => Promise<void>;
  /** W-2635: the invoice-first switch is on, so `restateInvoices` rewrites every live invoice. */
  invoiceLed?: boolean;
  /** W-1900: the attempt's collector (see `OverpayJudgeScope.excessToCredit`); used only by a staff correction or sale edit. */
  excessToCredit?: ExcessMoves;
};

async function judgeTail(
  deps: Parameters<typeof assertEditCannotOverpay>[0],
  tx: any,
  orderId: string,
  edit: EditTailInput,
): Promise<boolean> {
  const skip = edit.postDeliveryEdit && shouldSkipInPlaceResync(edit.heldItems);
  const staffEdit = edit.role === UserRole.OPERATOR || edit.role === UserRole.TENANT_ADMIN;
  // B1659: EVERY post-delivery edit (routed by status, the carrier or a held line; skipped or not) must reach the
  // order's invoices or is refused here, before the overpay judge: a skipped edit never reaches its `resync` scope.
  if (edit.postDeliveryEdit && !edit.leftBehind)
    await assertEditReachesInvoices(tx, deps.tenantId, orderId, edit.heldItems, edit.role).catch(
      async (e) => {
        throw await refusalWithPlan(e, deps, tx, orderId, edit);
      },
    );
  const billedBefore = !edit.postDeliveryEdit && isFullyBilled(edit.heldItems);
  if (billedBefore) edit.markFullyBilled?.();
  // B1593 (R4): the judge projects what the edit restates; a sale restates its invoice even when nothing was delivered
  const sale = edit.sale === true || (edit.invoiceLed === true && staffEdit && !edit.preEdit); // W-2628: so does an invoice-led office edit
  // W-1726 a1: a CORRECT edit restates in its own tx whatever its pre-edit lines read, so it is judged with resync scope
  const resync =
    (edit.postDeliveryEdit && !skip) ||
    sale ||
    edit.hasCorrectEntry === true ||
    (billedBefore && (await partDraftsFollow(tx, orderId))); // W-2667: the floors see the drafts' rebuild
  // W-2667: a resync asks the floor for no plan, so relink here, before both judges, as the restate will.
  if (resync && edit.invoiceLed && !edit.postDeliveryEdit) {
    await withOrderBillingLock(tx, deps.tenantId, orderId);
    await relinkExactPairs(tx, orderId);
  }
  const projected = await assertEditCannotOverpay(deps, tx, orderId, {
    resync, // the in-place re-sync will restate the invoices
    // A staff edit may reach the DRAFT partials whenever no rebuild restates the invoices (skipped, or the
    // re-sync bails on an unclean partition). Whether it does is decided by projectEditedInvoiceTotals with
    // the SAME predicate the writer uses (reconcileOrderAfterEdit's `rebuilt`), so the scope is a superset.
    partials: staffEdit,
    priorOrderTotal: edit.priorOrderTotal,
    // Only set when true, so an ordinary edit hands the judge exactly the scope it always did.
    ...(edit.routedByHeldLines === true || edit.hasCorrectEntry === true
      ? { requireFullProjection: true }
      : {}),
    overpayMessage: edit.hasCorrectEntry === true ? CORRECT_OVERPAY_MESSAGE : undefined,
    judged: edit.judged,
    // W-1900: only a staff edit that restates in its own tx, by a signed-in user (the recorder needs one)
    ...(staffEdit && edit.excessToCredit?.user.sub && (edit.hasCorrectEntry === true || sale)
      ? { excessToCredit: edit.excessToCredit }
      : {}),
  });
  // B1595: every order-door edit (office, operator, driver, buyer) meets the credit floor, whatever the overpay scope.
  await assertNoCutBelowCredit(tx, deps.tenantId, orderId, {
    projected,
    held: edit.preEdit ?? edit.heldItems,
    feesBefore: edit.feesBefore,
    restates: edit.invoiceLed,
    judges: (id) => !edit.judged?.has(id),
    // By the writer's own branch: a resync already asked (at.projected); after delivery nothing else is rebuilt
    plan:
      resync || (edit.postDeliveryEdit && !edit.invoiceLed)
        ? undefined
        : async () => {
            // W-2667: the restate relinks exact pairs first, so the plan must too. Only here: the floor has read its
            // rows by now (they still match by product), and holds the billing lock.
            if (edit.invoiceLed) await relinkExactPairs(tx, orderId);
            return deps.invoices.projectEditedInvoiceTotals(tx, orderId, {
              resync: !!edit.invoiceLed,
              partials: false,
              draft: !edit.invoiceLed,
            });
          },
    postDelivery: edit.postDeliveryEdit,
    locked: resync || staffEdit, // the overpay judge already holds the billing lock
    // W-2579: only a driver's or buyer's edit keeps the credited-quantity floor (a platform admin is staff here)
    staffEdit: edit.role !== UserRole.DRIVER && edit.role !== UserRole.CUSTOMER,
  });
  return skip;
}

type OrderLine = {
  id?: string;
  orderItemId?: string | null; // an invoice row's order line
  productId?: string | null;
  qty?: unknown;
  subtotal?: unknown;
  unitPrice?: unknown;
  status?: unknown;
  // B1595 M2: the unit snapshot, so the qty axis can be read (`piecesPerQtyOf`)
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: number | null;
  promoFreeUnits?: number | null;
};
type Stored = OrderLine & { id: string; description: string };
const freeUnitsOf = (lines: ReadonlyArray<OrderLine>) =>
  lines.reduce((n, l) => n + Number(l.promoFreeUnits ?? 0), 0);
const figure = (lines: ReadonlyArray<OrderLine>) => ({
  qty: roundQty(lines.reduce((n, l) => n + Number(l.qty ?? 0), 0)),
  subtotal: roundMoney(lines.reduce((n, l) => n + Number(l.subtotal ?? 0), 0)),
  productId: lines[0]?.productId ?? null,
});

/**
 * B1595 (B1593 decision R2 + addendum): no order-door edit may cut an invoice line below what a live credit note or
 * return took from it (`creditRefusalOf`; W-2579: a staff edit may not cut it at all); increases pass (`cutsOf`). Judged under the billing lock, before any
 * restatement. A projected invoice is judged on the re-sync's planned rows; an unprojected one only when a writer still
 * rewrites it after commit (a DRAFT, or before delivery the issued deposit mirror), on its own order line's cut.
 */
export async function assertNoCutBelowCredit(
  tx: any,
  tenantId: string | null,
  orderId: string,
  at: {
    projected: Projected[];
    held: readonly OrderLine[];
    postDelivery: boolean;
    locked: boolean;
    staffEdit: boolean;
    feesBefore?: ReadonlyMap<string, unknown>; // only when this save already rewrote an invoice
    restates?: boolean; // W-2635: every invoice is restated after this check
    judges?: (invoiceId: string) => boolean; // W-2783: only these invoices
    plan?: () => Promise<Projected[]>; // W-2635: the writers' totals, for an invoice with no projection
  },
): Promise<void> {
  if (!at.locked) await withOrderBillingLock(tx, tenantId, orderId);
  const invoices: Array<{
    id: string;
    status: string;
    depositPercent: unknown;
    shippingFee?: unknown;
    total?: unknown;
    items?: Stored[];
  }> =
    (await tx.invoice.findMany({
      where: { orderId, status: { not: InvoiceStatus.VOID } },
      select: {
        id: true,
        status: true,
        depositPercent: true,
        shippingFee: true,
        total: true,
        // product.unitsPerBox: the stored line's axis falls back to its product's pack (sameAxis, as the headroom reads it)
        items: { include: { product: { select: { unitsPerBox: true } } } },
      },
      orderBy: { id: "asc" },
    })) ?? [];
  let after: ReadonlyArray<OrderLine> | undefined;
  let planned: Promise<Projected[]> | undefined; // W-2635: asked once per edit, figures only
  // W-2601: the fee is the one figure typed on this door that isn't a line; the edit has already written it on the order
  const order = invoices.length
    ? await tx.order.findFirst({ where: { id: orderId }, select: { shippingFee: true } })
    : null;
  const orderFee = roundMoney(Number(order?.shippingFee ?? 0));
  // W-2635: a fee split over the order's invoices is compared as their sum, not invoice by invoice
  const billedFees = roundMoney(invoices.reduce((n, i) => n + Number(i.shippingFee ?? 0), 0));
  for (const inv of invoices) {
    if (at.judges?.(inv.id) === false) continue;
    const items = inv.items ?? [];
    const projection = at.projected.find((p) => p.invoiceId === inv.id);
    const plan = projection?.lines;
    const rewritten =
      inv.status === InvoiceStatus.DRAFT ||
      (!at.postDelivery && inv.depositPercent != null) ||
      !!at.restates;
    if (!plan && !rewritten) continue; // nothing rewrites it, so nothing of it can drop
    const fee = roundMoney(Number(inv.shippingFee ?? 0));
    const changes: Parameters<typeof cutsOf>[1] = {};
    // per line: the free units a promotion moved onto it, and the price the line is written at
    const freed: Record<string, { units: number; price: number }> = {};
    for (const s of items) {
      if (!s.orderItemId && (plan || !s.productId)) continue; // a manual line or a fee
      const mine = (l: OrderLine) =>
        l.status !== "CANCELLED" &&
        (s.orderItemId
          ? (plan ? l.orderItemId : l.id) === s.orderItemId
          : l.productId === s.productId);
      if (plan) {
        const planned = plan.filter(mine);
        const heirs = figure(planned);
        freed[s.id] = {
          units: freeUnitsOf(planned) - freeUnitsOf([s]),
          price: Number(planned[0]?.unitPrice ?? 0),
        };
        changes[s.id] = {
          ...heirs,
          productChanged: heirs.productId !== (s.productId ?? null),
          // B1595 M2 (R-1781): another axis under a cited line is refused, never converted (`by: "unit"`)
          unitChanged: !!planned[0] && !sameAxis(s, planned[0]),
        };
        continue;
      }
      const rows: ReadonlyArray<OrderLine> = (after ??=
        (await tx.orderItem.findMany(heldLinesOf(orderId))) ?? []);
      const [wasRows, nowRows] = [at.held.filter(mine), rows.filter(mine)];
      const [was, now] = [figure(wasRows), figure(nowRows)];
      freed[s.id] = {
        units: freeUnitsOf(nowRows) - freeUnitsOf(wasRows),
        price: Number(nowRows[0]?.unitPrice ?? 0),
      };
      changes[s.id] = {
        qty: roundQty(Math.max(0, Number(s.qty) - Math.max(0, was.qty - now.qty))),
        subtotal: roundMoney(Number(s.subtotal) - Math.max(0, was.subtotal - now.subtotal)),
        productChanged: !!s.orderItemId && now.productId !== was.productId,
        unitChanged: !!wasRows[0] && !!nowRows[0] && !sameAxis(wasRows[0], nowRows[0]),
      };
    }
    const cuts = cutsOf(items, changes);
    const credit = await creditByLineOf(
      tx,
      inv.id,
      items.map((s) => s.id),
    );
    if (!credit.uncitedCredit && Object.keys(credit.creditByLine ?? {}).length === 0) continue;
    const stored = roundMoney(Number(inv.total ?? 0));
    // the writer's rebuild first: a price-follow figure is what it writes only where it rebuilds nothing
    const figured =
      (await (planned ??= at.plan?.() ?? Promise.resolve([]))).find(
        (p) => p.invoiceId === inv.id,
      ) ?? projection;
    const newTotal = figured && roundMoney(figured.projectedTotal);
    const totalFalls = newTotal !== undefined && newTotal < stored - OVERPAID_EPSILON;
    // a fee this save already took off, or an order fee below what the invoices bill. W-2601: a planned fall from
    // tax drift or a cent alone is not a lower total beside an untied memo. No figure: nothing rebuilds it.
    const lowersTotal =
      fee < roundMoney(Number(at.feesBefore?.get(inv.id) ?? fee)) ||
      (orderFee < billedFees && totalFalls);
    // W-2601: free units moved by the promotion are not a staff cut; such a line keeps the quantity and money floors
    const moved = Object.fromEntries(
      items
        .filter((s) => {
          const [cut, gain] = [cuts[s.id], freed[s.id]];
          if (!cut || cut.productChanged || cut.unitChanged || !gain || gain.units <= 0)
            return false;
          const paid = roundMoney(cut.subtotal + roundMoney(gain.units * gain.price));
          return cut.qty >= Number(s.qty) && paid >= roundMoney(Number(s.subtotal));
        })
        .map((s) => [s.id, cuts[s.id]]),
    );
    const rest = Object.fromEntries(Object.entries(cuts).filter(([id]) => !(id in moved)));
    const hit =
      creditRefusalOf(
        credit,
        { money: true, lineChanges: rest, lowersTotal, totalFalls, newTotal },
        at.staffEdit,
      ) ?? creditRefusalOf(credit, { money: true, lineChanges: moved }, false);
    if (!hit) continue;
    if ("belowCredited" in hit)
      throw new ConflictException({
        code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT,
        message: belowCreditedMessage(hit.belowCredited),
        invoiceId: inv.id,
        uncited: false,
        creditedTotal: hit.belowCredited,
      });
    const line = "lineId" in hit ? items.find((s) => s.id === hit.lineId) : undefined;
    const note: { creditNoteId: string } | null = line
      ? await tx.creditNoteItem.findFirst({
          where: { invoiceItemId: line.id, creditNote: { status: { not: "VOID" } } },
          select: { creditNoteId: true },
        })
      : null; // none when only a return took from the line
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT,
      message:
        "by" in hit && hit.by === "lowered"
          ? "This change lowers an invoice line that a credit memo or return already covers."
          : "This change cuts an invoice line below what a credit memo or return already took.",
      invoiceId: inv.id,
      uncited: !line, // a credit memo citing no line: no cut of this invoice passes
      ...(line && {
        creditNoteId: note?.creditNoteId ?? null,
        invoiceItemId: line.id,
        orderItemId: line.orderItemId ?? null,
        productName: line.description,
        by: "by" in hit ? hit.by : null, // "qty" | "money" | "product" | "unit" | "lowered": which floor refused
        credited: credit.creditByLine?.[line.id],
        next: { qty: cuts[line.id].qty, subtotal: cuts[line.id].subtotal },
      }),
    });
  }
}
