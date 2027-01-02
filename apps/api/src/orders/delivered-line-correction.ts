import { ConflictException, HttpException } from "@nestjs/common";
import { InvoiceStatus, OrderStatus, UserRole, type OrderItem } from "@prisma/client";
import { roundMoney, sumSignedMoney } from "@routeflow/pricing";
import type { CorrectionBasis } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { AfterCommit } from "../common/after-commit";
import type { InvoicesService } from "../invoices/invoices.service";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import {
  basisFromRows,
  deliveredBasisByLine,
  evidenceOrigin,
  isEvidenceRow,
  RAISED_ON_INVOICE_NOTE,
} from "../invoices/delivered-basis-by-line";
import { assertOrderEditNotLocked } from "../regulated/filing-lock";
import { editCopyFor, splitAfterEdit } from "../invoices/invoice-order-match";
import { assertNoWrittenOffInvoice } from "./edit-overpay-judge";
import { creditAcross, newExcessMoves, type ExcessMoves } from "../invoices/excess-to-credit";
import {
  settleLeftOverInTx,
  settleRestatedMoneyInTx,
  type RestatedMoneyDeps,
} from "../invoices/restated-money";
import {
  linesUnderCredit,
  projectedHeldForCut,
  projectedPassHolds,
} from "./delivered-line-projection";
import {
  deliveredLineModes,
  evidenceOfModes,
  factsOfModes,
  issuedEditAsker,
  readInvoiceLed,
  type EvidenceRowRead,
  type DeliveredModeInput,
  type DeliveredModes,
} from "./delivered-line-facts";
import { CORRECTABLE_STATUSES, isAdminForCorrection } from "./delivered-line-edit-mode";
import {
  asBilled,
  assertBillOnlyShape,
  assertDeliveredFiguresKnown,
  assertDeliveredLinesUntouched,
  assertDeliveredToShape,
  deliveredLockApplies,
  entryChangesQuantity,
  entryTouchesLine,
  holdsLiveDeliveredLine,
  isDeliveredLine,
  STAMPED_NOT_STAMPED_MESSAGE,
  isStampedAnswer,
  isStampedAnswerOnly,
  reduceDeliveredLineEntries,
  renamesUnit,
  touchesFigurelessLine,
  withHeldQtyWhenPriceOnly,
  type DeliveredLockEntry,
  type DeliveredLockLine,
} from "./delivered-line-lock";
import { markRaised, sameLines, stampAddedCharges } from "./delivered-stamp";
import { lockReturnCustomersOf } from "../returns/return-customer-lock";
import { backToPending, restateMirrorInTx } from "../invoices/correction/mirror-door";
import { followInvoiceLines } from "../invoices/correction/follow-invoice-lines";
import { saleHasSiblings } from "../invoices/correction/sale-invoice-links";
import {
  assertEachSiblingKeepsALine,
  isEditableSaleGroup,
} from "../invoices/correction/sibling-group";
import {
  SaleEditDryRun,
  dryRunMoneyOf,
  saleRevisionOf,
  saleRowsByProduct,
  stockLinesOf,
  type SaleRevisionInput,
} from "../invoices/correction/sale-revision";
import {
  lockInlineReturnCustomer,
  noteSale,
  type PreparedInlineReturn,
} from "./order-inline-return";
import { dropCreditWatch } from "./credit-watch-response";
import { onlyPricesMoved, pricesMoved } from "./edit-return-price";
import {
  POST_DELIVERY_EDIT_STATUSES,
  routedByHeldLines,
  routingUnderLock,
  type CarrierEditGuard,
} from "./order-carrier-guard";
import {
  EMPTIES_INVOICE_MESSAGE,
  FILED_MONTH_MESSAGE,
  ORDER_CHANGED_DURING_EDIT_MESSAGE,
  UNPROJECTED_CUTTING_MESSAGE,
  fill,
  lockedCopy,
} from "./delivered-line-copy";
import {
  assertPartKeepsALine,
  readPartLines,
  type PartLines,
} from "../invoices/assert-part-keeps-a-line";
import type { UpdateOrderItemsDto } from "./dto/update-order-items.dto";
import { notesAlone } from "./note-alone";
import { editReplacesLines } from "./order-edit-payload";
import { markGoodsKept } from "./line-stock-record";
import {
  bookedPieces,
  needsLivePack,
  singlesOnShelf,
  STOCK_LINE_UNIT_SELECT,
  type StockLineUnits,
} from "./order-stock";
import { loadLiveUnitsPerBoxByProduct } from "./live-pack-map";
import {
  carryBilledCounts,
  heldCountsAfter,
  invoiceLeftBehind,
  writtenOrder,
} from "./held-short-counts";
import { asIfBilled, noteOwed } from "./invoice-owed";
import { shouldSkipInPlaceResync, type HeldCounts } from "./merge-idempotency";
import { heldWithCounts } from "./old-delivered-count";
import { correctedDeliveredFor, heldDeliveredFor } from "./corrected-delivered";
import {
  endCorrection,
  voidDraftInTx,
  type CorrectionEditOpts,
  type CorrectionInput,
} from "./correction-void-draft";
import { keepLineDiscount } from "./line-discounts";
import { OFFICE_MARKED_NOTE } from "./office-evidence-completion";
import { handSplitDrafts } from "../invoices/split-draft-reconcile";
import { unbilledDiscount } from "../invoices/order-discount-share";
import { loadResyncInputs } from "../invoices/resync-plan";

/**
 * SA-1506 PR-1a (Amendment 1, C1-C2, B2-B5, B8): the edit-side glue of a delivered-line correction, kept out of
 * `orders.service.ts` (its size ratchet). One `DeliveredLineEdit` per `updateOrderItems` call:
 *  - `assertPre` (advisory, before any side effect) and `assertLocked` (authoritative, on the Order-locked read inside
 *    the edit transaction) load the decisions of `deliveredLineEditMode` and run the B1234 guards with them;
 *  - `reduce` cuts a restated entry to its note / reason (B7) and reads an admin's DELETE as CANCEL (B8);
 *  - `applyCorrections` runs AFTER the per-line writes, in the same transaction: it lowers the delivered column of a
 *    corrected line (or zeroes a taken-off one), restates the line's OFFICE evidence rows in place (never deleting
 *    one), writes the `order.line-corrected` audit row, and returns the `correctedDelivered` map the stock settle reads.
 *
 * The corrected delivered figure is `correctedDeliveredFor`'s: a cut below it takes the delivered figure down with it, a
 * take-off (`deliveredTo: 0`) zeroes it, a raise leaves a part-delivered line's figure where it was (the rest is still to
 * deliver) and carries a fully delivered line's figure with its quantity.
 */
const EPS = 0.0005;

/**
 * SA-1544 (as) / A9 9.3 item 5: the edit transaction's budget. The correction lock class (an admin on a CONFIRMED or
 * PARTIALLY_DELIVERED order that holds a live delivered line: a superset of every edit that can restate in the tx) gets
 * 20 s, every other edit 15 s. Both stay under `LONG_BUDGET_MS` (30 s, common/tx-retry.ts) so an expiry (P2028) is retried;
 * exhaustion is the existing 503 LOCK_UNAVAILABLE "Nothing was saved", never a 409.
 */
export const EDIT_TX_BUDGET_MS = { correction: 20_000, other: 15_000 } as const;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

export interface DeliveredLineEditInput {
  deps: DeliveredModeInput["deps"] &
    RestatedMoneyDeps & {
      invoicesService?: Pick<
        InvoicesService,
        | "resyncOrderInvoicesForEdit"
        | "voidInvoiceInTx"
        | "reconcileOrderDraftInvoice"
        | "followPartialPrices"
      >;
    };
  /** The pre-tx order read (with `lineItems`). */
  order: DeliveredModeInput["order"] & {
    lineItems?: DeliveredModeInput["held"];
    tenantId?: string | null;
    customerId?: string;
  };
  dto: {
    items?: readonly DeliveredLockEntry[];
    replaceAll?: boolean;
    inlineReturn?: unknown;
    previewReturn?: boolean;
  };
  user: (DeliveredModeInput["user"] & { sub?: string; impersonatedBy?: string }) | undefined;
  isDiffPayload: boolean;
  prisma: { forTenant(): any; getTenantId(): string | null };
  /** IF-1S PR 3: an invoice-led sale correction sent from PATCH /invoices/:id (the translator's token and reason). */
  sale?: SaleRevisionInput;
  /** W-1726 PR1b: the runner's void-and-cut (never a request body). */
  correction?: CorrectionInput;
  /** W-2846: a new cart folded into this open order (staff's or the customer's), not a person's edit of its lines. */
  mergesCart?: boolean;
  /** W-3803: a return is typed beside this edit, which only asks for its total. */
  beside?: boolean;
}

export interface DeliveredLineEdit {
  assertPre(): Promise<DeliveredModes>;
  /**
   * The tx's FIRST statement (replaces `lockInlineReturnCustomer`): the customer's returns lock, always for an inline
   * return and, for the pre-transaction lock class (A2 M5), for the correction's own sake.
   */
  lockFirst(
    tx: any,
    inlineRet: Parameters<typeof lockInlineReturnCustomer>[1],
    customerId: string,
    /** W-1963 C3: the customer-credit lock, after every returns lock and before the void and the Order row. */
    creditLock?: () => Promise<unknown>,
  ): Promise<void>;
  assertLocked(tx: any, held: DeliveredModeInput["held"]): Promise<DeliveredModes>;
  /** What the credit limit compares `newTotal` with; on a sale edit the difference is what its written invoices rose. */
  totalBefore(tx: any, orderTotal: number, newTotal: number): Promise<number>;
  /** Call after `assertLocked` (it reads the locked status that decides the strip). */
  reduce<T extends DeliveredLockEntry>(
    modes: DeliveredModes,
    held: DeliveredModeInput["held"],
    items: T[] | undefined,
  ): T[] | undefined;
  /** The judge inputs (B4/B6, B1593 `sale`): see `judgeEditTail`. Call after `assertLocked`. */
  judgeFlags(
    held: ReadonlyArray<{ status?: unknown; deliveredQty?: unknown }>,
    status: string,
    carrier: CarrierEditGuard,
    /** W-3683: an ask for the total goes on where the save stops to ask. */
    ask?: boolean,
  ): {
    routedByHeldLines: boolean;
    hasCorrectEntry: boolean;
    sale: boolean;
    invoiceLed: boolean;
    unbilled: number;
    preview?: boolean;
    markRestated: (invoiceId: string, heldCounts?: HeldCounts, otherKept?: string) => void;
    heldCounts?: HeldCounts;
    asIfBilled?: ReadonlyArray<{ qty?: unknown; invoicedQty?: unknown }>;
    markFullyBilled: () => void;
    checkParts: (tx: any) => Promise<void>;
    /** W-1900: this attempt's collector of excess-to-credit moves (see `judgeTail`). */
    excessToCredit: ExcessMoves;
  };
  applyCorrections(
    tx: any,
    modes: DeliveredModes,
    held: ReadonlyArray<CorrectionHeldLine>,
    lineIdentity?: "stable" | "recreated",
    opts?: { askOnly?: unknown },
  ): Promise<Map<string, number> | undefined>;
  /**
   * SA-1536 (ab), §8.4 item 3: an edit whose correction map is not empty restates every live invoice of the order IN the
   * edit transaction (`resyncOrderInvoicesForEdit(orderId, unbilled, tx, after, actor)`), under the billing lock the edit already
   * holds (no second lock, no new lock order). A null answer while a live invoice exists is the typed 409
   * ORDER_INVOICES_NEED_REVIEW; EVERY throw propagates untouched (SA-1544 (aq)), so a lock or timeout error
   * (40P01, 40001, P2034, P2028) reaches `retryStockTx`. Sets `restatedInTx()` when it restated.
   */
  restateInvoices(
    tx: any,
    corrected: Map<string, number> | undefined,
    /** The after-save resync will run: it rebuilds an emptied draft to 0.00 (W-2646). */
    resyncFollows?: boolean,
    /** W-3747: the return this save carries; a new price reaches the invoice before the return is credited from it. */
    ret?: PreparedInlineReturn | null,
    /** W-3802: a sale edit's credit check, run once its invoices are written and before a dry run stops. */
    credit?: (() => Promise<unknown>) | null,
  ): Promise<void>;
  /** SA-1544 (ar): this attempt restated the invoices inside the edit tx, so the post-commit tail neither resyncs nor follows prices. */
  restatedInTx(): boolean;
  /** W-1763: the rows the restating attempt rebuilt (carrying `restatedFrom`), for the edit response's notice; [] otherwise. */
  restatedRows(): any[];
  /** The post-commit routing's view of this attempt's in-tx restatement: `restatedInTx` with `restatedRows`. */
  restatement(): {
    restatedInTx: boolean;
    restatedRows: any[];
    skipInvoiceSync: boolean;
    notesAlone: boolean;
    fullyBilledBefore: boolean;
    heldCounts?: HeldCounts;
    keptInvoiceId?: string;
    owedInvoiceId?: string;
    unbilled: number;
    behind: any[];
  };
  /**
   * SA-1544 (as): the edit tx options, `EDIT_TX_BUDGET_MS` by lock class. Headroom over Prisma's 5 s default: the merge
   * branch issues per-line queries inside the transaction (same shape as create()'s in-tx per-line work).
   */
  txOptions(): { timeout: number };
  /** W-3803: asked with an attempt's refusal: true = run it again, now without a price that only the rule beside a return let in. */
  again: (refusal: unknown) => boolean;
  /** W-3803: this attempt holds a price only the rule beside a return let in, so a preview asks all the save asks. */
  letsIn(): boolean;
  /** Send the invoice-updated emits `restateInvoices` queued; call once, after the edit transaction has committed. */
  flushAfterCommit(): void;
}

export type CorrectionHeldLine = DeliveredLockLine & {
  status?: unknown;
  qty?: unknown;
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: number | null;
  unitPrice?: unknown;
  productId?: string | null;
  countFromInvoice?: true; // W-2598
};

/**
 * The correction lock class (A2 M5), decided BEFORE the transaction: the edits that take the customer's returns lock as the
 * first statement and get the correction budget, so only they may CORRECT under the Order lock. Master's class is a tenant
 * admin on a CONFIRMED / PARTIALLY_DELIVERED order that holds a live delivered line. IF-1S PR 2 (R-681): the class follows the
 * decider, so it also holds every edit whose pre-transaction decisions already answer CORRECT for a line (an invoice-led
 * DELIVERED order, a non-admin corrector `mayRestock` allows). With the switch off the decider answers CORRECT only inside
 * master's class, so the order-led answer is master's (delivered-line-correction.lock-class.parity.spec.ts).
 */
export function inCorrectionLockClass(
  p: { role: string | undefined; hasTenant: boolean; status: string; preHolds: boolean },
  preModes?: DeliveredModes,
): boolean {
  const master =
    isAdminForCorrection(p.role, p.hasTenant) &&
    CORRECTABLE_STATUSES.includes(p.status) &&
    p.preHolds;
  return master || [...(preModes?.values() ?? [])].some((d) => d.mode === "CORRECT");
}

/** What the fourth argument of `updateOrderItems` says to this module (no transaction is ever passed). */
export const ofOpts = (opts?: CorrectionEditOpts) => ({
  sale: opts?.sale,
  correction: opts?.correction,
  beside: opts?.askOnly?.besideReturn,
});

export function deliveredLineEdit(i: DeliveredLineEditInput): DeliveredLineEdit {
  const tenantId = i.prisma.getTenantId();
  const noted = notesAlone(i.dto as UpdateOrderItemsDto); // read before the save, which rewrites its entries
  const mayEditIssued = issuedEditAsker(i.prisma, i.user, tenantId); // IF-2c: asked once, pre-tx, reused under the lock
  // W-1726: the projected cut (null = judge on the pre-edit lines). `assertPre` and `assertLocked` read the same rule.
  let projectedNow: DeliveredModeInput["held"] | null = null;
  const modesOn = async (db: any, held: DeliveredModeInput["held"], status: string) => {
    projectedNow = await projectedHeldForCut(db, i.order.id, held, i.dto, i.isDiffPayload);
    return deliveredLineModes({
      deps: i.deps,
      db,
      order: i.order,
      held,
      projected: projectedNow ?? undefined,
      status,
      user: i.user,
      tenantId,
      mayEditIssued,
      readLed: ledRead,
    });
  };
  let projectedPass = false; // this attempt's CORRECT answer came from the projection (W-1726)
  let lockedStatus = i.order.status;
  // A2 M5: the lock class is decided BEFORE the transaction (`inCorrectionLockClass`). Only that class takes the returns lock
  // for its own sake, so only it may CORRECT.
  const preHolds = holdsLiveDeliveredLine(i.order.lineItems);
  const classInput = {
    role: i.user?.role,
    hasTenant: !!tenantId,
    status: i.order.status,
    preHolds,
  };
  let inLockClass = inCorrectionLockClass(classInput); // widened by `assertPre` from the decider's answers
  // IF-1S PR 2 / W-2574: the switch, read once per request (the facts and the engine share the answer). W-3734: a sent
  // sale's own edit follows the invoice-led rules whatever the switch says; `isSaleEdit` decided who may make one.
  let invoiceLedRead: Promise<boolean> | undefined;
  let billed = 0; // what the sale's invoices billed before this attempt
  const billedNow = async (tx: any): Promise<number> => {
    const where = { orderId: i.order.id, status: { not: InvoiceStatus.VOID } };
    const live: any[] = await tx.invoice.findMany({ where, select: { total: true } });
    return sumSignedMoney(live.map((inv) => Number(inv.total)));
  };
  let ledOn = false; // the read's answer, for the sync `judgeFlags`
  const ledRead = (): Promise<boolean> =>
    (invoiceLedRead ??= (
      i.sale && !i.sale.mirror
        ? Promise.resolve(true)
        : readInvoiceLed(
            i.deps,
            i.prisma as typeof i.prisma & Parameters<typeof readInvoiceLed>[1],
            tenantId,
          )
    ).then((on) => (ledOn = on)));
  const ledByFacts = (modes: DeliveredModes) => factsOfModes(modes)?.invoiceLed ?? false;
  const judgedModes = async (db: any, held: DeliveredModeInput["held"], status: string) => {
    const modes = await modesOn(db, held, status);
    // W-3234: beside a line billed short, a change not marked as a correction gets the answer it always got
    const facts = factsOfModes(modes);
    if (facts?.inPlaceLineIds) {
      // W-3175: on a Delivered order only an entry marked as a correction is one. Every other save is judged as before: a
      // price sent alone (`reduce` keeps it), and another unit too, which a correction never changes.
      const marked = (l: (typeof held)[number]) =>
        i.isDiffPayload &&
        !beside &&
        (i.dto.items ?? []).some(
          (e) =>
            (e.id ?? e.orderItemId) === l.id &&
            !renamesUnit(e, l) &&
            (e.correctDelivered || (e.deliveredTo ?? e.customerHas) != null),
        );
      for (const l of held)
        if (modes.get(l.id)?.mode === "CORRECT" && !marked(l))
          (modes as Map<string, object>).set(l.id, { mode: "LOCKED", reason: "REOPEN_FIRST" });
      return modes;
    }
    if (!facts?.invoiceLed || !facts.partlyInvoiced || deliveredLockApplies(status)) return modes;
    for (const e of i.dto.items ?? []) {
      const l = held.find((x) => x.id === (e.id ?? e.orderItemId));
      if (!l || modes.get(l.id)?.mode !== "CORRECT") continue;
      const marked = e.correctDelivered || e.billOnly || (e.deliveredTo ?? e.customerHas) != null;
      if (
        beside ||
        (renamesUnit(e, l) && !i.sale) ||
        (!marked && entryTouchesLine({ ...e, unitPrice: undefined }, l))
      )
        (modes as Map<string, object>).set(l.id, { mode: "LOCKED", reason: "SPLIT_BILL" });
    }
    return modes;
  };
  /** IF-1S PR 2 (R-680 N3): a DELIVERED line with no delivered figure is refused on an invoice-led sale. */
  const assertFigures = async (
    held: DeliveredModeInput["held"],
    status: string,
    modes: DeliveredModes,
  ) => {
    if (touchesFigurelessLine(status, held, i.dto.items) && (await ledRead()))
      assertDeliveredFiguresKnown(status, held, i.dto.items);
  };
  /** W-2598: an old line with no delivered count is judged and settled at the billed quantity (the one rule's own file). */
  const countsOf = (db: any, held: DeliveredModeInput["held"], status: string) =>
    heldWithCounts(db, { id: i.order.id, status }, held, ledRead);
  let untouchedOld: Array<{ id: string; deliveredQty?: unknown }> = []; // from the invoice; this save changes no quantity of it
  let returnsLockTaken = false;
  const changedDuringEdit = () =>
    new ConflictException({
      code: API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT,
      message: ORDER_CHANGED_DURING_EDIT_MESSAGE,
    });
  let hasCorrectEntry = false;
  let restated = false;
  let restatedRows: any[] = []; // W-1763: the rebuilt rows of the attempt that restated
  let excess = newExcessMoves({}); // W-1900: the judge collects, `restateInvoices` runs or refuses (one per attempt)
  let heldBefore: DeliveredModeInput["held"] = []; // W-3747: the lines under the Order lock, before the line writes
  const beside = i.dto.inlineReturn != null || !!i.beside; // W-3803: a return in the same save
  let underCredit = new Set<string | null>(); // W-3803: read under the Order lock, for a save with a return
  let sentAgain = false; // W-3803: the same return once more: it is saved already, with the prices that could go along
  let letIn: Array<{ id: string; moves: number }> = []; // W-3803: this attempt's prices that only a return beside them let in
  const leftOut = new Set<string>(); // W-3803: the lines whose price a refused attempt leaves out of the next one
  let partsBefore: PartLines | null = null; // W-2646: read under the Order lock, before the line writes
  let restatedByEdit: string | undefined; // B1659 C1b: the combined write restated the DRAFT in the edit tx (set by the judge, per attempt)
  let fullyBilledBefore = false; // W-2667: set by the judge, per attempt
  let heldCounts: HeldCounts | undefined; // W-2846: set after this attempt's line writes; the judge and the restatement read it
  let recreatedCounts: HeldCounts | undefined; // W-2846: what each line a full-list save re-created had billed
  let rebuilds = false; // W-2846: this edit's invoices follow it (per attempt)
  let asks = false; // W-3353: switch off, an office price alone: money left over is asked about (per attempt)
  let laterHeld: HeldCounts | undefined; // W-2846: they don't, so what the edit adds is owed (delivered, switch off)
  let billedLines: ReadonlyArray<CorrectionHeldLine> | undefined; // W-2846: the held lines, what is owed counted as billed
  let kept = false; // W-2846: the judge left the invoices as they are (per attempt)
  let keptInvoiceId: string | undefined;
  let otherKeptId: string | undefined; // W-2783: set by the judge, per attempt
  let owedInvoiceId: string | undefined; // W-2846: set at the end of every attempt that rebuilds
  let unbilled = 0; // W-3086: read under the Order lock, before the line writes
  let behind: any[] = []; // the same: a draft of these that the edit changes is named
  let saleBefore: Map<string, number> | undefined; // IF-1S PR 3: the sale's SALE rows before this attempt's settle
  const after = new AfterCommit();
  const staff = i.user?.role === UserRole.OPERATOR || i.user?.role === UserRole.TENANT_ADMIN;
  const sent = i.dto.items;
  let named = sent ?? []; // W-1726 PR1b: the one line a runner's cut names (null when the edit names more)
  const cutLine = named.length === 1 ? (named[0].id ?? named[0].orderItemId ?? null) : null;
  const assertWith = (held: DeliveredModeInput["held"], status: string, modes: DeliveredModes) =>
    assertDeliveredLinesUntouched(
      { status },
      held,
      i.dto,
      i.user,
      i.isDiffPayload,
      modes,
      ledByFacts(modes),
      !!i.sale,
    );
  return {
    async assertPre() {
      assertDeliveredToShape(i.dto.items);
      assertBillOnlyShape(i.dto.items);
      const held = await countsOf(i.prisma.forTenant(), i.order.lineItems ?? [], i.order.status);
      const modes = await judgedModes(i.prisma.forTenant(), held, i.order.status);
      inLockClass = inCorrectionLockClass(classInput, modes);
      await assertFigures(held, i.order.status, modes);
      assertWith(held, i.order.status, modes);
      // W-2574: asked here, before the edit burns the inline return's credit-note number (reserved ahead of the edit tx).
      if ((!i.sale || i.sale.mirror) && !isStampedAnswerOnly(i.dto)) await ledRead(); // a mirror too
      return modes;
    },
    restatedInTx: () => restated || !!restatedByEdit,
    restatedRows: () => restatedRows,
    restatement: () => ({
      restatedInTx: restated || !!restatedByEdit,
      restatedRows,
      skipInvoiceSync: isStampedAnswerOnly(i.dto),
      notesAlone: noted,
      fullyBilledBefore,
      heldCounts,
      keptInvoiceId,
      otherKeptId,
      linesBefore: i.order.lineItems,
      owedInvoiceId: rebuilds ? owedInvoiceId : undefined, // switch off: as silent as before W-2846
      unbilled,
      behind,
    }),
    txOptions: () => ({
      timeout: inLockClass ? EDIT_TX_BUDGET_MS.correction : EDIT_TX_BUDGET_MS.other,
    }),
    /**
     * W-3803: a refused attempt that held a price only the new rule let in runs again without it, as before that rule:
     * the return is saved and the price stays. First without the one price that is in the way (the line the refusal
     * names, else the one that moves the order most the refused way), then without any of them.
     */
    again: (e) => {
      const status = e instanceof HttpException ? e.getStatus() : 500;
      // no right to type a price: the page sends the save again itself
      if (letIn.length === 0 || status >= 500 || status === 403) return false;
      const said = (e as HttpException).getResponse() as Record<string, unknown>;
      if (said.retryable) return false; // someone else is writing: nothing wrong with the price
      const way = String(said.code).startsWith("CREDIT_LIMIT_") ? 1 : -1;
      const most = letIn
        .filter((l) => l.moves * way > 0)
        .sort((a, b) => (b.moves - a.moves) * way)[0];
      const one = letIn.find((l) => l.id === said.orderItemId) ?? most;
      for (const l of leftOut.size === 0 && one ? [one] : letIn) leftOut.add(l.id);
      dropCreditWatch();
      return true;
    },
    letsIn: () => letIn.length > 0,
    async restateInvoices(tx, corrected, resyncFollows, ret, credit) {
      /** Beside a return, a new price: the sale as it was typed is noted before its invoice is rewritten. */
      const noteSaleBefore = async (): Promise<boolean> => {
        if (!ret || restatedByEdit) return false;
        if (!POST_DELIVERY_EDIT_STATUSES.has(lockedStatus) && !preHolds) return false;
        if (!(await pricesMoved(tx, i.order.id, heldBefore))) return false;
        const order = { orderId: i.order.id, customerId: i.order.customerId! };
        await noteSale(tx, ret, order, i.user as never);
        return true;
      };
      /** W-3747: what the after-save step would write, written now; that step then finds it done. */
      const invoicesFirst = async (): Promise<void> => {
        const priceAlone = excess.asks && resyncFollows;
        if (!priceAlone && !(await noteSaleBefore())) return;
        if (resyncFollows) {
          const rows = await i.deps.invoicesService!.resyncOrderInvoicesForEdit(
            i.order.id,
            unbilled,
            tx,
            after,
            i.user?.sub ?? null,
          );
          restated = rows !== null; // null: the after-save update runs and reports it, as without a return
          restatedRows = rows ?? [];
          if (!rows || !priceAlone) return;
          await assertCorrectionMonthOpen(tx, i); // W-3353: money may move here
          await settleRestatedMoneyInTx(tx, { ...money, rebuilt: rows });
        } else if (staff) {
          const followed = await i.deps.invoicesService!.followPartialPrices(
            i.order.id,
            tx,
            undefined,
            unbilled,
          );
          restatedRows = followed.rows; // still said after the save, whose own follow finds nothing left to move
          unbilled = 0; // handed on by that write
        }
      };
      // IF-1S.4 PR 4a: a preview stops here, whatever the restatement did: it reads the figures and throws, so the tx rolls back
      const dryRunStop = async (db: any): Promise<void> => {
        if (!i.sale?.dryRun) return;
        throw new SaleEditDryRun({
          ...(await dryRunMoneyOf(db, i.sale.invoiceId)),
          stock: stockLinesOf(saleBefore ?? new Map(), await saleRowsByProduct(db, i.order.id)),
          ...excess.moved.get(i.sale.invoiceId),
          ...creditAcross(excess.moved, i.sale.invoiceId),
          ...(excess.choices ? { choices: excess.choices } : {}),
          ...(await backToPending(db, i.order.id, lockedStatus)),
        });
      };
      // W-1726 PR1b: a runner's void-and-cut ends every exit the same way (not restated = 409; a dry run rolls back)
      const ended = async (db: any): Promise<void> => {
        // W-1900: a collected move the restate did not consume refuses the edit with the judge's own answer, on every exit
        if (excess.pending.length > 0) throw new ConflictException(excess.pending[0].body);
        if (i.correction)
          await endCorrection(db, i.correction, i.order.id, cutLine, restated || kept, saleBefore);
        await credit?.(); // W-3802
        await dryRunStop(db);
        if (!(rebuilds || laterHeld || kept) || isStampedAnswerOnly(i.dto)) return;
        owedInvoiceId = await noteOwed(
          db,
          { orderId: i.order.id, tenantId, userId: i.user?.sub },
          { held: heldCounts ?? laterHeld, kept, settled: (restated || !!restatedByEdit) && !kept },
        );
        if (kept) keptInvoiceId ??= owedInvoiceId;
      };
      const money = { deps: i.deps, orderId: i.order.id, tenantId, user: i.user, excess };
      after.reset();
      restated = false; // one answer per attempt: a retried callback starts clean
      restatedRows = [];
      if (ret) ret.sale = undefined;
      if (isStampedAnswerOnly(i.dto)) return ended(tx); // W-2172: no money moves, so no invoice is restated and no credit settled
      // IF-1S PR 2: an invoice-led edit always restates in this tx (the invoice is the sale); any other only for a correction.
      if (projectedPass) {
        // a2: the WRITTEN rows must still satisfy the pass the decider gave, or nothing is rebuilt
        const written = await tx.orderItem.findMany({
          where: { orderId: i.order.id },
          select: { qty: true, invoicedQty: true },
        });
        if (!projectedPassHolds(written))
          throw new ConflictException({
            code: API_ERROR_CODES.LINE_ALREADY_DELIVERED,
            message: lockedCopy("SPLIT_BILL"),
          });
      }
      const led = !!i.sale || (await ledRead()); // a sale correction always restates its invoice
      if ((!corrected || corrected.size === 0) && !led) {
        // W-2646: this edit rebuilds no invoice in this tx.
        if (!resyncFollows) await assertPartKeepsALine(tx, i.order.id, partsBefore, i.user?.role);
        await invoicesFirst();
        return ended(tx);
      }
      const live: Array<{
        id: string;
        invoiceNumber: string | null;
        invoiceGroupId: string | null;
        status: string;
        deliveryBatchId: string | null;
        total: unknown;
      }> = await tx.invoice.findMany({
        where: { orderId: i.order.id, status: { not: InvoiceStatus.VOID } },
        select: {
          id: true,
          invoiceNumber: true,
          invoiceGroupId: true,
          status: true,
          deliveryBatchId: true,
          total: true,
        },
        orderBy: { id: "asc" },
      });
      // B1593: a sale whose invoice was voided since the translator's read is stale (409 INVOICE_STALE), never a 200
      if (live.length === 0 && i.sale) await saleRevisionOf(i.sale, [], tenantId).assertCurrent(tx);
      if (live.length === 0) return ended(tx); // nothing bills these pieces: nothing to restate
      if (i.sale && !isEditableSaleGroup(live)) throw saleHasSiblings(i.order.id); // PR 3 / PR 8: re-judged under the lock
      const mirror = !!i.sale?.mirror; // W-2592: `restateMirrorInTx` judges a draft by the lines it will bill
      if (i.sale && !mirror) await assertEachSiblingKeepsALine(tx, i.order.id, live); // PR 8: no sibling restated empty
      if (led && !mirror) await assertInvoiceKeepsALine(tx, i.order.id, "billed"); // a "kept" take-off of every line is the void
      /** The invoices stay as they are; what a payment cleared since holds above one that went out still becomes credit. */
      const left = async () => {
        await settleLeftOverInTx(tx, live, money);
        return ended(tx);
      };
      if (kept) return left(); // W-2846
      const needReview = (why: string) =>
        new ConflictException({
          code: API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW,
          // W-2667: a buyer or driver gets their own sentence; "added on the invoice" isn't the only cause
          message:
            i.user?.role === UserRole.CUSTOMER || i.user?.role === UserRole.DRIVER
              ? editCopyFor(i.user.role)
              : fill(UNPROJECTED_CUTTING_MESSAGE, { invoiceNumber: live[0].invoiceNumber }),
          ...(i.correction ? { why } : {}), // W-1726 PR1b: the runner reads the reason
        });
      const sale = i.sale // IF-1S PR 3: the stock lines are this attempt's SALE rows (every writer holds the Order lock)
        ? saleRevisionOf(
            i.sale,
            stockLinesOf(saleBefore!, await saleRowsByProduct(tx, i.order.id)),
            tenantId,
          )
        : undefined;
      await noteSaleBefore(); // W-3803
      const rebuilt = i.sale?.mirror // W-2592: an undelivered order's draft keeps its own writer
        ? await restateMirrorInTx({
            tx,
            after,
            invoices: i.deps.invoicesService!,
            orderId: i.order.id,
            lockedStatus,
            input: i.sale,
            sale: sale!,
            actor: i.user?.sub ?? null,
          })
        : await i.deps.invoicesService!.resyncOrderInvoicesForEdit(
            i.order.id,
            unbilled,
            tx,
            after,
            i.user?.sub ?? null,
            sale,
            restatedByEdit, // W-3086: what its box showed is what is stored
            heldCounts,
          ); // no catch: a lock or timeout error is the retry loop's, never "needs review"
      // W-2667: hand-split drafts that cannot be restated stay, and the answer names them
      if (
        rebuilt === null &&
        !(await handSplitDrafts(tx, i.order.id, led || !partsBefore?.short))
      ) {
        await assertNoWrittenOffInvoice(tx, i.order.id); // B1652: a written-off invoice says so, in its own words
        // W-2938: split after an edit that kept a count: saved, the invoices stay as they are and the answer says so
        const second = led && !i.sale && !i.correction && (await splitAfterEdit(tx, i.order.id));
        if (!second) throw needReview("the invoices cannot be restated"); // an unclean partition
        kept = true;
        restatedByEdit = second;
        if (recreatedCounts) await carryBilledCounts(tx, i.order.id, recreatedCounts);
        keptInvoiceId = second;
        return left();
      }
      if (projectedPass) {
        // R1: a cut changes no issued invoice upward; a rise (price drift, a moved discount or tax) rolls the edit back
        const issued = live.filter((inv) => inv.status !== InvoiceStatus.DRAFT);
        const now: Array<{ id: string; total: unknown }> = issued.length
          ? await tx.invoice.findMany({
              where: { id: { in: issued.map((inv) => inv.id) } },
              select: { id: true, total: true },
            })
          : [];
        const was = new Map(issued.map((inv) => [inv.id, roundMoney(Number(inv.total))]));
        if (now.some((inv) => roundMoney(Number(inv.total)) > (was.get(inv.id) ?? Infinity)))
          throw needReview("an issued invoice would cost more");
      }
      // W-2667: a full list that left a draft without a row gets the answer it gets with the switch off
      const emptied = {
        id: { in: partsBefore?.parts.map((p) => p.id) ?? [] },
        items: { none: {} },
      };
      if (editReplacesLines(i.dto, i.user?.role) && (await tx.invoice.count({ where: emptied })))
        await assertPartKeepsALine(tx, i.order.id, partsBefore, i.user?.role, led);
      restated = true;
      restatedRows = rebuilt ?? [];
      // W-1900 / W-2591: money follows the new totals, in this tx (before `ended` reads the collector). W-2592: not on a
      // mirror, a draft that isn't a sent sale yet: its picked credit is settled after the commit, as on the order page, and a
      // cash move the judge collected (invoice-led, W-2628) stays pending, so `ended` refuses the save.
      if (!mirror) {
        const sale = { sale: !!i.sale, ask: i.sale?.dryRun ? i.sale.invoiceId : undefined };
        await settleRestatedMoneyInTx(tx, { ...money, ...sale, rebuilt: rebuilt ?? [] });
      }
      await ended(tx);
    },
    flushAfterCommit() {
      after.flush();
    },
    async lockFirst(tx, inlineRet, customerId, creditLock) {
      // W-3803: every attempt, one after a lock conflict too, starts from what was sent: `reduce` and a split line rewrite it
      named = (sent ?? []).map((e) => ({ ...e }));
      i.dto.items = sent && named;
      letIn = []; // the attempt can be refused before `reduce`: then it let nothing in
      if (inLockClass) {
        await lockReturnCustomersOf(tx, [i.order.id]);
        returnsLockTaken = true;
      }
      await lockInlineReturnCustomer(tx, inlineRet, customerId); // the same key as the class lock when it ran
      await creditLock?.();
      if (i.correction?.voidDraftId) {
        // W-1726 PR1b: the void of the unsent draft, after the returns lock and before the Order row (refused without that lock)
        if (!returnsLockTaken) throw changedDuringEdit();
        await voidDraftInTx(tx, {
          orderId: i.order.id,
          lineId: cutLine,
          voidDraftId: i.correction.voidDraftId,
          user: i.user,
          reason: i.correction.reason,
          invoices: i.deps.invoicesService!,
        });
      }
    },
    async assertLocked(tx, held) {
      // Applicability comes from the status read UNDER the Order lock (a delivery can flip the order after the pre-tx read).
      const locked = await tx.order.findUnique({
        where: { id: i.order.id },
        select: { status: true },
      });
      lockedStatus = locked?.status ?? i.order.status;
      heldBefore = held.map((l) => ({ ...l }));
      partsBefore = await readPartLines(tx, i.order.id);
      unbilled = await unbilledDiscount(tx, i.order.id);
      behind = (await loadResyncInputs(tx, i.order.id, ""))?.pairs ?? [];
      // SA-1544 (ap): the routing input read before the transaction must still hold under the lock, for EVERY role.
      routingUnderLock(preHolds, held);
      if (i.sale) {
        billed = await billedNow(tx);
        await followInvoiceLines(tx, i.order.id, held); // W-3802
      }
      const counted = await countsOf(tx, held, lockedStatus);
      held.forEach((l, n) => Object.assign(l, counted[n])); // the caller's rows: every later reader agrees
      untouchedOld = counted.filter(
        (l) =>
          l.countFromInvoice &&
          !named.some(
            (e) =>
              (e.id ?? e.orderItemId) === l.id &&
              entryTouchesLine({ ...e, unitPrice: undefined }, l),
          ),
      );
      const modes = await judgedModes(tx, held, lockedStatus);
      projectedPass =
        projectedNow != null &&
        !ledByFacts(modes) &&
        [...modes.values()].some((d) => d.mode === "CORRECT");
      const seen = held.map(asBilled); // W-3802
      await assertFigures(seen, lockedStatus, modes);
      if (!returnsLockTaken && [...modes.values()].some((d) => d.mode === "CORRECT"))
        throw changedDuringEdit(); // CORRECT under the lock, but the returns lock was not the first statement: nothing is written
      assertWith(seen, lockedStatus, modes);
      hasCorrectEntry = correctEntryOf(i.dto.items, seen, modes);
      if (hasCorrectEntry) await assertCorrectionMonthOpen(tx, i);
      const follows = ledByFacts(modes) || !shouldSkipInPlaceResync(held); // else no invoice takes the price
      underCredit = beside && follows ? await linesUnderCredit(tx, i.order.id) : new Set();
      const { returnKey } = (i.dto.inlineReturn ?? {}) as { returnKey?: string };
      const same = { returnKey, orderId: i.order.id };
      sentAgain = !!returnKey && !!(await tx.return.findFirst({ where: same }));
      return modes;
    },
    totalBefore: async (tx, orderTotal, newTotal) =>
      i.sale ? sumSignedMoney([newTotal, billed, -(await billedNow(tx))]) : orderTotal,
    reduce: (modes, booked, items) => {
      const held = booked.map(asBilled);
      // W-3175: for a line it loaded as correctable the page sends a new price or unit with no quantity. The line's own
      // quantity goes along, whatever the line is by now (a return, another box size), or the change would be dropped
      const inPlace = !!factsOfModes(modes)?.inPlaceLineIds;
      // W-3803: so does a new price beside a return, on any delivered line, unless a refused attempt left it out. Not a
      // lower one on a line an earlier credit covers: where no refusal says so (6 of 10 billed, 3 of them returned) the
      // order would take the price and the invoice wouldn't
      const lowersCredited = (e: DeliveredLockEntry, l: (typeof held)[number]) =>
        Number(e.unitPrice ?? l.unitPrice) < Number(l.unitPrice) &&
        (underCredit.has(l.id) || (!!l.productId && underCredit.has(l.productId)));
      const priced = (e: DeliveredLockEntry, l: (typeof held)[number]) =>
        isDeliveredLine(l) &&
        !renamesUnit(e, l) &&
        entryTouchesLine(e, l) &&
        !sentAgain &&
        !leftOut.has(l.id) &&
        !lowersCredited(e, l);
      const withQty = <T extends DeliveredLockEntry>(e: T): T => {
        const line = held.find((l) => l.id === (e.id ?? e.orderItemId)) as CorrectionHeldLine;
        if (!line || line.status === "CANCELLED" || !(inPlace || priced(e, line))) return e;
        const taken = withHeldQtyWhenPriceOnly(e, line);
        // a CORRECT line's price was taken, or refused, before this rule too
        if (taken !== e && !inPlace && modes.get(line.id)?.mode !== "CORRECT") {
          const at = (price: unknown) =>
            keepLineDiscount(line as any, {
              ...line,
              unitPrice: Number(price),
              qty: Number(line.qty),
            }).subtotal;
          letIn.push({ id: line.id, moves: at(e.unitPrice) - at(line.unitPrice) });
        }
        return taken;
      };
      const kept = !inPlace && !beside ? items : items?.map(withQty);
      return reduceDeliveredLineEntries(
        { status: lockedStatus },
        held,
        kept,
        modes,
        ledByFacts(modes),
      );
    },
    judgeFlags: (held, status, carrier, ask) => {
      restatedByEdit = undefined; // one answer per attempt: judged before restateInvoices, which resets `restated`
      const draft = !!i.sale?.mirror || (asks && !hasCorrectEntry); // money only a kept discount leaves over waits
      excess = { ...newExcessMoves(i.user ?? {}), draft, asks };
      fullyBilledBefore = false;
      kept = false;
      keptInvoiceId = undefined;
      otherKeptId = undefined;
      return {
        excessToCredit: excess,
        unbilled,
        preview: (ask || i.dto.previewReturn) && letIn.length === 0,
        routedByHeldLines: routedByHeldLines(status, carrier, held),
        hasCorrectEntry,
        // B1593 (R4): a sale correction restates its invoice in this tx, delivered or not; W-2592: a mirror is judged as the
        // order door's edit; W-2672: not a saved draft's, which nothing else projects (money received must still count)
        sale: !!i.sale && (!i.sale.mirror || status === "DRAFT"),
        invoiceLed: ledOn, // W-2635: the invoice is the sale, so this edit restates it whatever the credit check planned
        heldCounts,
        asIfBilled: billedLines,
        markRestated: (invoiceId, now, otherKept) => {
          otherKeptId = otherKept;
          restatedByEdit = invoiceId; // B1659 C1b: the post-commit tail neither resyncs nor follows prices
          unbilled = 0; // W-3086: handed on by that write
          heldCounts = now;
        },
        markFullyBilled: () => {
          fullyBilledBefore = true;
        },
        keepInvoices: async (tx, asked, leftId) => {
          kept = true;
          restatedByEdit = leftId ?? i.order.id; // nor does the post-commit tail touch them
          if (recreatedCounts) await carryBilledCounts(tx, i.order.id, recreatedCounts);
          keptInvoiceId = leftId ?? (await invoiceLeftBehind(tx, i.order.id, asked));
        },
        checkParts: (tx) => assertPartKeepsALine(tx, i.order.id, partsBefore, i.user?.role, ledOn),
      };
    },
    async applyCorrections(tx, modes, held, lineIdentity, opts) {
      // W-2846: only with the switch on. Off, a draft rebuilt before delivery bills the whole order; a delivered one stays.
      rebuilds = await ledRead();
      const delivered = POST_DELIVERY_EDIT_STATUSES.has(lockedStatus) || preHolds;
      const recreated = lineIdentity === "recreated";
      billedLines = rebuilds ? await asIfBilled(tx, i.order.id, held) : undefined;
      const list = recreated ? writtenOrder(named, held, i.user?.role) : undefined;
      const placed =
        rebuilds || (delivered && shouldSkipInPlaceResync(held))
          ? await heldCountsAfter(tx, i.order.id, held, {
              asked: billedLines ?? (await asIfBilled(tx, i.order.id, held)),
              recreated: list,
              joined: i.mergesCart ? [] : undefined,
            })
          : undefined;
      heldCounts = rebuilds ? placed?.held : undefined;
      laterHeld = rebuilds ? undefined : placed?.held;
      recreatedCounts = recreated ? placed?.billed : undefined;
      if (i.sale || i.correction) saleBefore = await saleRowsByProduct(tx, i.order.id); // before the settle, under the Order lock
      if (i.sale && !i.sale.mirror) await stampAddedCharges(tx, i.order.id, held);
      markGoodsKept(
        (i.dto.items ?? []).filter((e) => e.billOnly).map((e) => e.id ?? e.orderItemId),
      );
      const corrected = await applyLineCorrections(tx, i, modes, held);
      // W-3353: switch off, so never the invoice page's save: that one restates its sale and keeps the credit
      asks =
        !opts?.askOnly && // a question for the total reads nothing more
        staff &&
        delivered &&
        !rebuilds &&
        !i.dto.inlineReturn &&
        (await onlyPricesMoved(tx, i.order.id, heldBefore));
      // W-3234: a count raised without the correction's mark beside a line billed short keeps the count it can be put back to
      if (rebuilds && lockedStatus === "DELIVERED") await markRaisedBesideShort(tx, i, modes, held);
      if (untouchedOld.length === 0) return corrected;
      // at the figure they already book: the settle moves nothing and the stamp leaves the line without a count (W-2598)
      return new Map([
        ...(corrected ?? []),
        ...untouchedOld.map((l) => [l.id, Number(l.deliveredQty)] as const),
      ]);
    },
  };
}

/** W-3234, W-2783: the locked lines this edit raised, whose delivered count it leaves; billed short (SPLIT_BILL), only those without delivery rows. */
async function markRaisedBesideShort(
  tx: any,
  i: DeliveredLineEditInput,
  modes: DeliveredModes,
  held: ReadonlyArray<CorrectionHeldLine & StockLineUnits>,
): Promise<void> {
  const basis = await deliveredBasisByLine(tx, i.order.id);
  const lines = held.filter((h) => {
    const d = modes.get(h.id);
    if (d?.mode === "CORRECT") return officeBesideShort(i, modes, h.id);
    return d?.mode === "LOCKED" && (d.reason !== "SPLIT_BILL" || !basis.byLineId.has(h.id));
  });
  if (!lines.length) return;
  const now = await tx.orderItem.findMany({
    where: { id: { in: lines.map((l) => l.id) }, status: { not: "CANCELLED" } },
    select: { id: true, productId: true, qty: true, ...STOCK_LINE_UNIT_SELECT },
  });
  const pairs = sameLines(lines, now as Array<StockLineUnits & { id: string }>);
  await markRaised(tx, i.order.id, i.prisma.getTenantId(), pairs, basis.raisedFrom);
}

/** The `deliveredTo` the edit sent for one line (the DTO allows 0 only, with a take-off). */
function deliveredToOf(items: readonly DeliveredLockEntry[] | undefined, lineId: string) {
  return (items ?? []).find((e) => (e.id ?? e.orderItemId) === lineId)?.deliveredTo ?? null;
}

/** True when an entry actually changes (or takes off) a CORRECT line: a restated entry is not a correction. */
function correctEntryOf(
  items: readonly DeliveredLockEntry[] | undefined,
  held: DeliveredModeInput["held"],
  modes: DeliveredModes,
): boolean {
  const byId = new Map(held.map((l) => [l.id, l]));
  return (items ?? []).some((e) => {
    const id = e.id ?? e.orderItemId;
    const line = id ? byId.get(id) : undefined;
    return !!line && modes.get(line.id)?.mode === "CORRECT" && entryTouchesLine(e, line);
  });
}

/** C3: a correction that moves money in a filed month stays a 409, judged inside the edit transaction. */
async function assertCorrectionMonthOpen(tx: any, i: DeliveredLineEditInput): Promise<void> {
  try {
    await assertOrderEditNotLocked(tx, i.order.id, i.dto as any, {
      tenantId: (i.user as any)?.tenantId ?? i.prisma.getTenantId(),
      role: i.user?.role,
    });
  } catch (e: any) {
    const periodKey = e?.getResponse?.()?.periodKey;
    if (e instanceof ConflictException && periodKey)
      throw new ConflictException({
        ...(e.getResponse() as object),
        message: fill(FILED_MONTH_MESSAGE, { month: String(periodKey) }),
      });
    throw e;
  }
}

/** One restated evidence row, for the audit row. */
export interface RestatedRow {
  id: string;
  before: number;
  after: number;
}

/**
 * B3: lower a line's OFFICE evidence rows (no route stop, no driver) in place, newest first, so that their sum equals
 * `target`. A row is never deleted: it keeps its type, note and time and carries the lower figure (down to 0). Driver
 * proof, POD, change requests and payments are not touched. Returns what moved.
 */
export async function restateOfficeRows(
  tx: any,
  orderId: string,
  lineId: string,
  target: number,
): Promise<RestatedRow[]> {
  const rows: Array<{ id: string; type: string; quantityDelivered: unknown }> =
    await tx.deliveryMutation.findMany({
      where: { orderId, orderItemId: lineId, routeRunStopId: null, driverId: null },
      select: { id: true, type: true, quantityDelivered: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
  const live = rows.filter((m) => isEvidenceRow(m) && m.type !== "REFUSED");
  let excess = r3(live.reduce((s, m) => s + Number(m.quantityDelivered), 0) - target);
  const moved: RestatedRow[] = [];
  for (const m of live) {
    if (excess <= EPS) break;
    const before = Number(m.quantityDelivered);
    const after = r3(Math.max(0, before - excess));
    if (after === before) continue;
    await tx.deliveryMutation.update({ where: { id: m.id }, data: { quantityDelivered: after } });
    moved.push({ id: m.id, before, after });
    excess = r3(excess - (before - after));
  }
  return moved;
}

/**
 * A2 commit 5, the evidence restatement seam (signature fixed for PR-1c): NONE moves the column only (no row is created
 * or deleted: an office "Mark delivered" wrote none); OFFICE restates the line's office rows in place, newest first;
 * ROUTE (a driver or stop's rows) is PR-1c's writer. The decider locks ROUTE in PR-1a, so it is unreachable; if PR-1a's
 * commits ever reached master alone (they never deploy alone, SA-1514 M-d) it answers a typed 409 (LOCKED ROUTE), never a 500.
 */
export async function restateLineEvidence(
  tx: any,
  ctx: {
    orderId: string;
    tenantId: string | null;
    /** The order's evidence rows (the edit's one read). */
    evidence: ReadonlyArray<EvidenceRowRead>;
  },
  line: { id: string; productId?: string | null },
  corrected: number,
  basis: CorrectionBasis,
  /** The line's FINAL quantity: a NONE line below it gets ONE office row (SA-1520 M-1). */
  finalQty?: number,
): Promise<RestatedRow[]> {
  if (basis === "NONE") {
    // D' = final qty stays column-only (the reader bills a row-less line in full); a short D' needs a row to bill D'.
    if (finalQty != null && corrected < finalQty - EPS && corrected > EPS) {
      // An order that is or was on a run never reaches here: the decider locks its lines (ROUTE, SA-1533 M-3).
      await writeOfficeRow(tx, ctx, line, corrected);
    }
    return [];
  }
  if (basis === "OFFICE") {
    const sum = officeRowSum(ctx.evidence, line.id);
    if (corrected > sum + EPS) {
      await writeOfficeRow(tx, ctx, line, r3(corrected - sum));
      return [];
    }
    return restateOfficeRows(tx, ctx.orderId, line.id, corrected);
  }
  throw new ConflictException({
    code: API_ERROR_CODES.LINE_ALREADY_DELIVERED,
    message: lockedCopy("ROUTE"),
  });
}

/** Sum of the line's OFFICE evidence rows, folded from the edit's one evidence read. */
function officeRowSum(rows: ReadonlyArray<EvidenceRowRead>, lineId: string): number {
  return r3(
    rows
      .filter(
        (m) =>
          m.orderItemId === lineId &&
          isEvidenceRow(m) &&
          evidenceOrigin(m) === "office" &&
          m.type !== "REFUSED",
      )
      .reduce((s, m) => s + Number(m.quantityDelivered), 0),
  );
}

/** ONE office DELIVERED row (no stop, no driver), the same shape `completeOfficeEvidencedLines` writes. */
async function writeOfficeRow(
  tx: any,
  ctx: { orderId: string; tenantId: string | null },
  line: { id: string; productId?: string | null },
  quantityDelivered: number,
): Promise<string | null> {
  // P-3: DeliveryMutation.tenantId is nullable in the schema; a row this writer makes always names its tenant.
  if (!ctx.tenantId) throw new Error("writeOfficeRow: the order's tenantId is required");
  const row = await tx.deliveryMutation.create({
    data: {
      orderId: ctx.orderId,
      tenantId: ctx.tenantId,
      orderItemId: line.id,
      productId: line.productId ?? null,
      routeRunStopId: null,
      driverId: null,
      type: "DELIVERED",
      quantityDelivered,
      note: OFFICE_MARKED_NOTE,
    },
  });
  return row?.id ?? null;
}

/** The one `order.line-corrected` row (actor, impersonator, order, line, then `meta`), written by every correction. */
async function writeCorrectionAudit(
  tx: any,
  i: DeliveredLineEditInput,
  lineId: string,
  meta: Record<string, unknown>,
): Promise<void> {
  await tx.auditLog.create({
    data: {
      tenantId: i.order.tenantId ?? null,
      userId: i.user?.sub ?? null,
      impersonatedBy: i.user?.impersonatedBy ?? null,
      action: AUDIT_ACTIONS.ORDER_LINE_CORRECTED,
      entityType: "Order",
      entityId: i.order.id,
      meta: {
        actor: i.user?.sub ?? null,
        impersonatedBy: i.user?.impersonatedBy ?? null,
        orderId: i.order.id,
        lineId,
        ...meta,
      },
    },
  });
}

/** W-2172: the line's latest stamped-line answer (`stampedAnswer` starting with `family`), newest first; null when none. */
async function lastStampedAnswer(
  tx: any,
  i: DeliveredLineEditInput,
  lineId: string,
  family: "NEVER_LEFT" | "CUSTOMER_HAS",
): Promise<Record<string, any> | null> {
  const rows: Array<{ meta: any }> = await tx.auditLog.findMany({
    where: {
      action: AUDIT_ACTIONS.ORDER_LINE_CORRECTED,
      entityId: i.order.id,
      ...(i.order.tenantId ? { tenantId: i.order.tenantId } : {}),
    },
    orderBy: { createdAt: "desc" },
    select: { meta: true },
  });
  const hit = rows.find(
    (r) => r.meta?.lineId === lineId && String(r.meta?.stampedAnswer ?? "").startsWith(family),
  );
  return hit?.meta ?? null;
}

/**
 * W-2172 (S1) "customer has them" and its undo: ONE office evidence row of the delivered figure (the line is then counted, so a
 * return reads extras first) or that row removed again. Nothing else moves: no stock, no figure, no invoice, no Return.
 * Repeating the answer writes nothing. The undo needs the row this answer wrote and refuses a line with other office rows.
 */
async function answerCustomerHas(
  tx: any,
  i: DeliveredLineEditInput,
  h: CorrectionHeldLine,
  entry: DeliveredLockEntry,
  rows: ReadonlyArray<EvidenceRowRead>,
): Promise<void> {
  const figure = Number(h.deliveredQty ?? 0);
  const sum = officeRowSum(rows, h.id);
  let answer = "CUSTOMER_HAS";
  let moved: RestatedRow;
  if (entry.customerHas === true) {
    if (sum > EPS) return; // already counted
    const id = await writeOfficeRow(
      tx,
      { orderId: i.order.id, tenantId: i.order.tenantId ?? null },
      h,
      figure,
    );
    moved = { id: id ?? "", before: 0, after: figure };
  } else {
    answer = "CUSTOMER_HAS_UNDO";
    const prior = await lastStampedAnswer(tx, i, h.id, "CUSTOMER_HAS");
    const rowId = prior?.stampedAnswer === "CUSTOMER_HAS" ? prior.evidenceRows?.[0]?.id : null;
    const row = rowId
      ? await tx.deliveryMutation.findFirst({
          where: { id: rowId, orderId: i.order.id, orderItemId: h.id },
          select: { id: true, quantityDelivered: true },
        })
      : null;
    if (!row || Math.abs(Number(row.quantityDelivered) - sum) > EPS)
      throw new ConflictException({
        code: API_ERROR_CODES.LINE_ALREADY_DELIVERED,
        message: STAMPED_NOT_STAMPED_MESSAGE,
      });
    await tx.deliveryMutation.delete({ where: { id: row.id } });
    moved = { id: row.id, before: Number(row.quantityDelivered), after: 0 };
  }
  await writeCorrectionAudit(tx, i, h.id, {
    taken_off: false,
    qty: { before: Number(h.qty), after: Number(h.qty) },
    deliveredQty: { before: figure, after: figure },
    evidenceRows: [moved],
    stockDeltaPieces: 0,
    stampedAnswer: answer,
    reason: entry.deliveredReason?.trim() ?? null,
  });
}

/** W-2172: an undo of "never left" is a raise back to the figure that answer lowered from, and only while that answer stands. */
async function assertRaiseUndoesNeverLeft(
  tx: any,
  i: DeliveredLineEditInput,
  lineId: string,
  column: number,
  next: number,
): Promise<void> {
  const prior = await lastStampedAnswer(tx, i, lineId, "NEVER_LEFT");
  const ok =
    prior?.stampedAnswer === "NEVER_LEFT" &&
    Math.abs(Number(prior.deliveredQty?.after) - column) <= EPS &&
    next <= Number(prior.deliveredQty?.before) + EPS;
  if (!ok)
    throw new ConflictException({
      code: API_ERROR_CODES.LINE_ALREADY_DELIVERED,
      message: STAMPED_NOT_STAMPED_MESSAGE,
    });
}

/** W-2783: a line the office counted, on a delivered order billed short. Raised, its rows stay as a driver's do; the marker keeps the count before. */
function officeBesideShort(i: DeliveredLineEditInput, modes: DeliveredModes, id: string): boolean {
  const f = factsOfModes(modes);
  const led = !i.sale && !!f?.invoiceLed && f.orderStatus === "DELIVERED";
  return led && f.partlyInvoiced && f.officeLineIds.has(id);
}

async function applyLineCorrections(
  tx: any,
  i: DeliveredLineEditInput,
  modes: DeliveredModes,
  held: ReadonlyArray<CorrectionHeldLine>,
): Promise<Map<string, number> | undefined> {
  // W-2598: an old line that is never CORRECT below (a route sale's): its count, the billed quantity, becomes real here
  for (const h of held.filter((l) => l.countFromInvoice && modes.get(l.id)?.mode !== "CORRECT")) {
    const e = (i.dto.items ?? []).find((x) => (x.id ?? x.orderItemId) === h.id);
    if (!e || !entryTouchesLine({ ...e, unitPrice: undefined }, h)) continue;
    const where = { id: h.id, orderId: i.order.id };
    await tx.orderItem.update({ where, data: { deliveredQty: h.deliveredQty } });
  }
  const corrected = new Map<string, number>();
  const ids = held.filter((l) => modes.get(l.id)?.mode === "CORRECT").map((l) => l.id);
  if (ids.length === 0) return undefined; // an ordinary edit hands the stock settle exactly what it always did
  const afterRows: CorrectionHeldLine[] = await tx.orderItem.findMany({
    where: { id: { in: ids }, orderId: i.order.id },
  });
  const afterById = new Map(afterRows.map((a) => [a.id, a]));
  const [was, is] = await singlesOnShelf(tx, i.order.id, [...held], afterRows); // W-3985: sized as the stock settle does
  // The evidence read ONCE under the Order lock (A5 j): the decisions' own rows, folded here; the line writes leave evidence alone.
  const loaded = evidenceOfModes(modes) ?? { rows: [] };
  const basis = basisFromRows(loaded.rows);
  const { raisedFrom } = await deliveredBasisByLine(tx, i.order.id);
  for (const h of held) {
    const a = afterById.get(h.id);
    if (!a || modes.get(h.id)?.mode !== "CORRECT") continue;
    const struck = a.status === "CANCELLED" && h.status !== "CANCELLED";
    const money = (v: unknown) => (v == null ? null : roundMoney(Number(v)));
    // SA-1546 (bb): a delivered figure moves only when the entry changed a quantity (qty, boxes, pieces) or took the line
    // off. A price is never a delivered statement: a price-only entry keeps the column, the rows and the map untouched
    // (the price lands through the write loop; the audit row still records it, delivered before = after).
    // SA-1546 M3: read from the ENTRY as sent against the held line, never from the row after the write (a legacy non-canonical
    // split is rewritten by the write loop, so the after row can differ although the entry named only a price).
    const entry = (i.dto.items ?? []).find((e) => (e.id ?? e.orderItemId) === h.id);
    if (entry?.billOnly === true && !basis.byLineId.has(h.id))
      await tx.deliveryMutation.deleteMany({
        where: { orderItemId: h.id, note: RAISED_ON_INVOICE_NOTE },
      }); // W-2783: the customer keeps it all, so there is no raise left to take back
    if (entry?.billOnly === true) continue; // IF-1S PR 2: "kept": billed less, the delivered figure and evidence stay
    if (entry?.customerHas != null) {
      await answerCustomerHas(tx, i, h, entry, loaded.rows);
      continue;
    }
    const neverLeft = entry != null && isStampedAnswer(entry); // W-2172: only `deliveredTo` is left once `customerHas` is handled
    const quantityChanged =
      struck ||
      neverLeft ||
      (entry != null && (renamesUnit(entry, h) || entryChangesQuantity(entry, h)));
    if (!quantityChanged && money(a.unitPrice) === money(h.unitPrice)) continue;
    const heldD = Number(h.deliveredQty ?? 0);
    const figure = heldDeliveredFor({ id: h.id, qty: h.qty }, basis);
    const nextD = correctedDeliveredFor(
      {
        deliveredQty: figure,
        qty: h.qty,
        bookedDelivered: Math.min(heldD, raisedFrom?.get(h.id) ?? Infinity), // typed and taken back is no surplus the customer kept
      },
      {
        // W-2172: an undo raises the figure above the quantity, back to what the stamp was
        finalQty: neverLeft ? Math.max(Number(a.qty), Number(entry?.deliveredTo)) : Number(a.qty),
        struck,
        deliveredTo: deliveredToOf(i.dto.items, h.id),
      },
    );
    if (neverLeft) {
      if (Math.abs(nextD - heldD) <= EPS) continue; // a second click: nothing to write
      if (nextD > heldD) await assertRaiseUndoesNeverLeft(tx, i, h.id, heldD, nextD);
    }
    let restated: RestatedRow[] = [];
    const raised = Number(a.qty) > Number(h.qty) + EPS && officeBesideShort(i, modes, h.id);
    const moved =
      Math.abs(nextD - heldD) > EPS ||
      Math.abs(nextD - figure) > EPS ||
      needsLivePack(h) !== needsLivePack(a); // W-3175: 10 boxes made 10 pieces: the same number, other goods
    if (quantityChanged && !raised && moved) {
      await tx.orderItem.update({
        where: { id: h.id, orderId: i.order.id },
        data: { deliveredQty: nextD },
      });
      const d = modes.get(h.id);
      restated = await restateLineEvidence(
        tx,
        {
          orderId: i.order.id,
          tenantId: i.order.tenantId ?? null,
          evidence: loaded.rows,
        },
        h,
        nextD,
        d?.mode === "CORRECT" ? d.basis : "NONE",
        struck ? undefined : Number(a.qty),
      );
      corrected.set(h.id, nextD);
    }
    // The live pack comes through the one map the stock settle reads (R-358), never a second direct product read.
    const pack = h.productId
      ? (await loadLiveUnitsPerBoxByProduct(tx, [h.productId])).get(h.productId)
      : undefined;
    // SA-1533 (w): the booking rule has ONE home (`bookedTerms`, through `bookedPieces`), with the same map the stock settle
    // reads, so the audit row's delta can never drift from what the counter moved.
    const booked = bookedPieces(
      was.filter((l) => l.id === h.id).map((l) => ({ ...l, qty: l.qty })),
      struck ? [] : is.filter((l) => l.id === h.id).map((l) => ({ ...l, qty: l.qty })),
      pack,
      "stable",
      corrected,
    );
    await writeCorrectionAudit(tx, i, h.id, {
      taken_off: struck,
      qty: { before: Number(h.qty), after: Number(a.qty) },
      boxes: { before: h.boxes ?? null, after: a.boxes ?? null },
      pieces: { before: h.pieces ?? null, after: a.pieces ?? null },
      unitPrice: { before: money(h.unitPrice), after: money(a.unitPrice) },
      deliveredQty: { before: heldD, after: corrected.get(h.id) ?? heldD },
      evidenceRows: restated,
      stockDeltaPieces: r3(booked.before - booked.after),
      ...(neverLeft
        ? {
            stampedAnswer: nextD > heldD ? "NEVER_LEFT_UNDO" : "NEVER_LEFT",
            reason: entry?.deliveredReason?.trim() ?? null,
          }
        : {}),
    });
  }
  await assertInvoiceKeepsALine(tx, i.order.id);
  return corrected.size > 0 ? corrected : undefined;
}

/** AD-3: an edit that leaves an invoiced order with no live line is a 409 (the tx rolls back: 0 writes). The step is the void. */
async function assertInvoiceKeepsALine(
  tx: any,
  orderId: string,
  /** IF-1S PR 2: "billed" counts only lines that still bill (a "kept" take-off leaves a live line at 0). */
  basis: "live" | "billed" = "live",
): Promise<void> {
  const live = await tx.orderItem.count({
    where: {
      orderId,
      status: { not: "CANCELLED" },
      ...(basis === "billed" ? { qty: { gt: 0 } } : {}),
    },
  });
  if (live > 0) return;
  const inv: { invoiceNumber: string } | null = await tx.invoice.findFirst({
    where: { orderId, status: { notIn: ["VOID"] } },
    select: { invoiceNumber: true },
    orderBy: { id: "asc" },
  });
  if (!inv) return;
  throw new ConflictException({
    code: API_ERROR_CODES.ORDER_EDIT_EMPTIES_INVOICE,
    message: fill(EMPTIES_INVOICE_MESSAGE, { invoiceNumber: inv.invoiceNumber }),
    invoiceNumber: inv.invoiceNumber,
  });
}

/**
 * B4: the Order's own status flip. A CONFIRMED order whose run has not dispatched goes back to PENDING on an edit that
 * changes a line's goods or price (W-3877: never for a note, a fee or a credit), unless the edit routes in place (a
 * reopened order that holds a live delivered line, or one with the carrier), where a PENDING flip would rewind a delivery
 * the order still carries. A driver's edit never flips it.
 */
export function confirmedEditReverts(
  order: { status: string; routeRun?: { status: string } | null },
  user: { role?: string } | undefined,
  postDeliveryEdit: boolean,
  [held, stored]: readonly [readonly PickLine[], readonly PickLine[]],
): boolean {
  const runDispatched = order.routeRun != null && order.routeRun.status !== "SCHEDULED";
  return (
    order.status === OrderStatus.CONFIRMED &&
    !runDispatched &&
    user?.role !== UserRole.DRIVER &&
    !postDeliveryEdit &&
    pickList(held) !== pickList(stored)
  );
}

type PickLine = Pick<
  OrderItem,
  "productId" | "name" | "unitLabel" | "boxes" | "qty" | "unitPrice" | "subtotal" | "status"
>;

/** The live lines' goods and money as stored, without ids: a customer's save re-creates its lines. */
const pickList = (lines: readonly PickLine[]) =>
  lines
    .filter((l) => l.status !== "CANCELLED")
    .map((l) => {
      const figures = [l.qty, l.unitPrice, l.subtotal].map(Number);
      return JSON.stringify([l.productId, l.name, l.unitLabel, l.boxes == null, ...figures]);
    })
    .sort()
    .join();
