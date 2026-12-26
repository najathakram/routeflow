import { ConflictException, Logger } from "@nestjs/common";
import { InvoiceStatus, OrderStatus, UserRole } from "@prisma/client";
import type { OrderEditNextStep } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { shouldSkipInPlaceResync } from "../orders/merge-idempotency";
import { withOrderBillingLock } from "./order-billing-lock";
import { relinkExactPairs } from "./invoice-line-relink";
import { orderLineTest } from "@routeflow/pricing";
import type { MismatchCode } from "@routeflow/pricing";
import { auditIssuedOutOfStep } from "./invoice-audit";
import { judgeOrderForIssue } from "./out-of-step-finder";
import { invoicesNeedReview, orderInvoicesNeedReviewError } from "./invoice-partition";
import { leftDrafts } from "./split-draft-reconcile";
import { partitionInvoiceLines, type KeepFacts } from "./resync-plan";

/**
 * B1659 (panel decision 2026-12-04, O2 AMENDED): the ONE home of "can an order write reach the order's invoices?".
 *
 * INV-1: after any write that touches an order's lines commits, (a) every live invoice line that is an order line
 * (`orderLineTest`) points at one live line of the order, (b) the quantity the linked lines bill equals each line's
 * invoicedQty, (c) a sole mirror DRAFT keeps billing every line in full, (d) any remainder is billed at delivery or
 * raises the needs-review flag that blocks hand-over and Send. A write that would break (a)-(c) is a 409
 * ORDER_INVOICES_NEED_REVIEW with nothing written; a post-commit update that fails returns `invoiceOutOfStep`.
 *
 * Callers: the order edit judge (`judgeEditTail`, every post-delivery edit: staff, driver, buyer, merges), the merge
 * replay, the door change request, the DELIVERED hand-over (pickup-complete, counter completion), and Send. Reads only.
 */

/** The four answers (decision "The refusal condition"). */
export type OrderInvoiceReach = "NO_INVOICE" | "REACHES" | "PART_IN_STEP" | "OUT_OF_STEP";
/** Why an order is out of step with its invoices (carried on the 409 body and the post-commit marker). */
export type OutOfStepReason = "UNLINKED_LINE" | "SHARED_LINE" | "COUNT_MISMATCH" | "RESYNC_BAILED";

export interface ReachAnswer {
  reach: OrderInvoiceReach;
  invoiceId?: string;
  reason?: OutOfStepReason;
  nextStep?: OrderEditNextStep;
}

/** An order line as the reach rule reads it: the HELD (pre-write) row, so an edit's own quantities never trip it. */
export type ReachLine = { id?: string; qty?: unknown; invoicedQty?: unknown };

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- an invoice item row (orderItemId, productId, systemKind, description, qty)
type ReachInvoice = { id: string; status?: string; items?: Array<Record<string, any>> | null };
type DatedInvoice = ReachInvoice & {
  createdAt: Date;
  order?: { deliveredAt?: Date | null } | null;
};

type ReachArgs = ReadonlyArray<ReachInvoice>;
type LiveLines = KeepFacts["lines"];

/** The ONE order-like test of the reach rule: a cancelled order line no longer makes a same-named invoice line an order line. */
const liveOrderLineTest = (liveLines: LiveLines) =>
  orderLineTest(liveLines.filter((l) => l.status !== "CANCELLED"));

const QTY_EPSILON = 0.001;

/**
 * The pure rule. `invoices` = the order's live (non-VOID) invoices, oldest first; `liveLines` = the order's live lines
 * (their names feed `orderLineTest`); `heldLines` = the lines as held before the write.
 * - NO_INVOICE: nothing to reach.
 * - REACHES: not partly invoiced (`shouldSkipInPlaceResync` false) and the partition is clean (`partitionInvoiceLines`,
 *   the writer's own rule, fed the SAME post-edit lines), so the in-place restatement rebuilds every invoice.
 * - PART_IN_STEP: partly invoiced, every order line on an invoice is linked, no line is billed by two invoices, and
 *   every held line's linked billed quantity equals its invoicedQty: the remainder create bills the rest at delivery.
 * - OUT_OF_STEP: anything else.
 */
export const judgeOrderInvoiceReach = (...args: Parameters<typeof reachOf>): ReachAnswer => {
  const a = reachOf(...args);
  return a.reach === "OUT_OF_STEP" ? { ...a, nextStep: refusalNextStep(a, args[0], args[1]) } : a;
};

/** Update from order only where it cures the refusal: a DRAFT's COUNT_MISMATCH, or its order-like UNLINKED_LINE (lens-1636). */
export function refusalNextStep(
  a: ReachAnswer,
  invoices: ReachArgs,
  liveLines: LiveLines,
): OrderEditNextStep {
  const at = invoices.find((i) => i.id === a.invoiceId);
  if (at?.status !== InvoiceStatus.DRAFT) return "CHANGE_INVOICE";
  const isOrderLine = liveOrderLineTest(liveLines);
  const orderLike = (at.items ?? []).some((it) => !it.orderItemId && isOrderLine(it));
  return a.reason === "COUNT_MISMATCH" || (a.reason === "UNLINKED_LINE" && orderLike)
    ? "UPDATE_FROM_ORDER"
    : "CHANGE_INVOICE";
}

function reachOf(
  invoices: ReachArgs,
  liveLines: LiveLines,
  heldLines: ReadonlyArray<ReachLine>,
): ReachAnswer {
  if (invoices.length === 0) return { reach: "NO_INVOICE" };
  const isOrderLine = liveOrderLineTest(liveLines);
  const unlinked = invoices.find((i) =>
    (i.items ?? []).some((it) => !it.orderItemId && isOrderLine(it)),
  );
  if (!shouldSkipInPlaceResync(heldLines)) {
    if (partitionInvoiceLines(invoices as never, { lines: liveLines }) !== null)
      return { reach: "REACHES" };
    // The writer bails: on an unlinked line (a hand-added fee line counts here unless it is on a DRAFT whose counts are
    // clean, PR-K, quick-1430), or a line two invoices bill.
    const untracked = invoices.find((i) => (i.items ?? []).some((it) => !it.orderItemId));
    return untracked
      ? { reach: "OUT_OF_STEP", invoiceId: (unlinked ?? untracked).id, reason: "UNLINKED_LINE" }
      : {
          reach: "OUT_OF_STEP",
          invoiceId: sharedLineInvoice(invoices) ?? invoices[0].id,
          reason: "SHARED_LINE",
        };
  }
  if (unlinked) return { reach: "OUT_OF_STEP", invoiceId: unlinked.id, reason: "UNLINKED_LINE" };
  const shared = sharedLineInvoice(invoices);
  if (shared) return { reach: "OUT_OF_STEP", invoiceId: shared, reason: "SHARED_LINE" };
  return countMismatch(invoices, heldLines) ?? { reach: "PART_IN_STEP" };
}

/** A held line whose linked billed quantity isn't its invoicedQty. */
function countMismatch(
  invoices: ReachArgs,
  heldLines: ReadonlyArray<ReachLine>,
): ReachAnswer | undefined {
  const billed = new Map<string, { qty: number; invoiceId: string }>();
  for (const inv of invoices)
    for (const it of inv.items ?? []) {
      if (!it.orderItemId) continue;
      const prev = billed.get(it.orderItemId as string);
      billed.set(it.orderItemId as string, {
        qty: (prev?.qty ?? 0) + Number(it.qty ?? 0),
        invoiceId: inv.id,
      });
    }
  for (const li of heldLines) {
    if (!li.id) continue;
    const b = billed.get(li.id);
    if (Math.abs((b?.qty ?? 0) - Number(li.invoicedQty ?? 0)) > QTY_EPSILON)
      return {
        reach: "OUT_OF_STEP",
        invoiceId:
          invoices.find((i) => i.status === InvoiceStatus.DRAFT)?.id ??
          b?.invoiceId ??
          invoices[0].id,
        reason: "COUNT_MISMATCH",
      };
  }
  return undefined;
}

/** The invoice whose line another live invoice also bills (two lines of the SAME invoice on one order line are fine). */
function sharedLineInvoice(invoices: ReadonlyArray<ReachInvoice>): string | null {
  const owner = new Map<string, string>();
  for (const inv of invoices)
    for (const it of inv.items ?? []) {
      if (!it.orderItemId) continue;
      const prev = owner.get(it.orderItemId as string);
      if (prev !== undefined && prev !== inv.id) return inv.id;
      owner.set(it.orderItemId as string, inv.id);
    }
  return null;
}

/** The reads of the rule, on the caller's client (a transaction holding the R-1 locks, where the caller has them). */
export async function orderInvoiceReach(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a tenant (transaction) client
  db: any,
  orderId: string,
  heldLines: ReadonlyArray<ReachLine>,
  invoiceLed?: boolean, // W-2846: given, an order split after an edit passes
): Promise<ReachAnswer> {
  const invoices: DatedInvoice[] = await db.invoice.findMany({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    orderBy: [{ createdAt: "asc" }, { invoiceNumber: "asc" }],
    select: {
      id: true,
      status: true,
      createdAt: true,
      order: { select: { createdAt: true, deliveredAt: true } }, // the discount mode (PR-K): no new query
      items: {
        select: {
          orderItemId: true,
          productId: true,
          systemKind: true,
          description: true,
          qty: true,
          priceType: true, // W-2743: the partition reads it
        },
      },
    },
  });
  if (invoices.length === 0) return { reach: "NO_INVOICE" };
  // PR-K: ALL the order's lines (cancelled too), read in the edit's own tx, the same facts the writer partitions by.
  const lines: KeepFacts["lines"] = await db.orderItem.findMany({
    where: { orderId },
    select: { id: true, name: true, productId: true, status: true, invoicedQty: true },
  });
  const answer = judgeOrderInvoiceReach(invoices, lines, heldLines);
  if (answer.reason !== "SHARED_LINE" || invoiceLed === undefined) return answer;
  // W-2846: two invoices bill the line only because an order edit kept its short count: the edit came after the first
  // invoice and before the one that bills the rest. Such an order takes its edits and its invoices stay as they are. An
  // edit after delivery kept the count before W-2846 too, unless the invoice leads.
  const { invoiceId, reason } = answer;
  const [first] = invoices;
  const shared = invoices.find((i) => i.id === invoiceId)?.createdAt;
  if (first.order?.deliveredAt && (await termsChanged(db, orderId, heldLines))) return answer;
  const until = invoiceLed ? [shared] : [shared, first.order?.deliveredAt ?? shared];
  const between = { gt: first.createdAt, lt: new Date(Math.min(...until.map(Number))) };
  const source = { in: ["EDIT", "CHANGE_REQUEST"] };
  if (!(await db.orderRevision.count({ where: { orderId, source, createdAt: between } })))
    return answer;
  return countMismatch(invoices, heldLines) ?? { reach: "PART_IN_STEP", invoiceId, reason };
}

/**
 * W-2938: did the edit change a billed line's price, product or unit? Such a delivered split bill is not kept: no one step
 * puts it right. Reads without a price (the doors, before their write) have nothing to compare.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the edit transaction
async function termsChanged(db: any, orderId: string, before: ReadonlyArray<object>) {
  const terms = (l: any) =>
    [l.productId, Number(l.unitPrice), l.unitsPerBox, l.unitLabel, Number(l.promoFreeUnits)].join();
  const billed = before.filter((l: any) => "unitPrice" in l && Number(l.invoicedQty) > 0);
  if (!billed.length) return false;
  const now = new Set((await db.orderItem.findMany({ where: { orderId } })).map(terms));
  return billed.some((l) => !now.has(terms(l)));
}

/**
 * W-2938: was the order split onto a second invoice after an edit? The edit kept a short count (W-2846), so what the
 * rule can't reach on such an order is left as it is, not refused. As for SHARED_LINE above: without invoice-first, only
 * an edit before delivery counts. Answers that second invoice.
 */
export async function splitAfterEdit(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the edit transaction
  db: any,
  orderId: string,
  invoiceLed: boolean,
  before: ReadonlyArray<object> = [],
): Promise<string | undefined> {
  const [first, second] = await db.invoice.findMany({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    orderBy: [{ createdAt: "asc" }, { invoiceNumber: "asc" }],
    select: { id: true, createdAt: true, order: { select: { deliveredAt: true, status: true } } },
  });
  if (!second) return undefined;
  const done = first.order?.deliveredAt || first.order?.status === OrderStatus.DELIVERED;
  if (done && (await termsChanged(db, orderId, before))) return undefined;
  const delivered = invoiceLed ? null : first.order?.deliveredAt;
  const until = new Date(Math.min(Number(second.createdAt), Number(delivered ?? second.createdAt)));
  const where = {
    orderId,
    source: { in: ["EDIT", "CHANGE_REQUEST"] },
    createdAt: { gt: first.createdAt, lt: until },
  };
  return (await db.orderRevision.count({ where })) ? second.id : undefined;
}

/** Box 3 (owner queue, recommended texts shipped): the edit refusal in the words of whoever made the edit. */
export const OUT_OF_STEP_EDIT_COPY = {
  staff:
    "Not saved. This order's invoice doesn't match its items, so this change can't reach it. Open the invoice and update it from the order, then save again.",
  staffChange:
    "Not saved. Changes to this order can't reach its invoices. Make the change on the invoice itself.",
  driver:
    "This change can't be saved from the route. Ask the office to update this order. Your stop isn't affected.",
  buyer: "We couldn't change this order. Contact your supplier to update it.",
} as const;

/** Box 3: the hand-over refusal (pickup-complete, counter completion). Nothing was charged or sent. */
export const OUT_OF_STEP_PICKUP_MESSAGE =
  "The invoice doesn't match this order. Nothing was charged or sent. Open the invoice to fix it, then complete the pickup.";

/** Send of an order-linked DRAFT that is missing order lines. */
export const OUT_OF_STEP_SEND_MESSAGE =
  "This invoice doesn't match its order, so it can't be sent. Update it from the order, then send it again.";

/** The race after the email: the invoice stopped matching its order between the pre-send read and the SENT write (SA-404a). */
export const OUT_OF_STEP_SEND_AFTER_EMAIL_MESSAGE =
  "This invoice stopped matching its order while its email was being sent. The customer received the email; nothing was marked sent. Update it from the order, then send it again.";

export function editCopyFor(role: string | undefined, nextStep?: OrderEditNextStep): string {
  if (role === UserRole.DRIVER) return OUT_OF_STEP_EDIT_COPY.driver;
  if (role === UserRole.CUSTOMER) return OUT_OF_STEP_EDIT_COPY.buyer;
  return nextStep === "CHANGE_INVOICE"
    ? OUT_OF_STEP_EDIT_COPY.staffChange
    : OUT_OF_STEP_EDIT_COPY.staff;
}

const outOfStepError = (
  message: string,
  at?: { reach?: OrderInvoiceReach; invoiceId?: string; reason?: string },
  nextStep?: OrderEditNextStep,
) =>
  new ConflictException({
    code: API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW,
    message,
    ...(at?.invoiceId ? { invoiceId: at.invoiceId } : {}),
    ...(at?.reason ? { reason: at.reason } : {}),
    ...(nextStep ? { nextStep } : {}),
  });

/**
 * The order edit's in-transaction check (`judgeEditTail`, every post-delivery edit, BEFORE the overpay judge): takes
 * the R-1 locks itself (Order, then the order's invoices), asks the reach rule on the HELD lines, and refuses
 * OUT_OF_STEP with a 409 that rolls the whole edit back. Returns the answer for the caller's routing.
 */
export async function assertEditReachesInvoices(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the edit transaction
  tx: any,
  tenantId: string | null,
  orderId: string,
  heldLines: ReadonlyArray<ReachLine>,
  role: string | undefined,
  invoiceLed?: boolean,
): Promise<ReachAnswer> {
  await withOrderBillingLock(tx, tenantId, orderId);
  // B1659 PR-B: an exact one-to-one pair gets its link back here, under the R-1 locks and before the reach answer, so
  // the edit goes through. Links only: no amount, no order line (invoice-line-relink.ts).
  await relinkExactPairs(tx, orderId);
  const answer = await orderInvoiceReach(tx, orderId, heldLines, invoiceLed);
  if (answer.reach === "OUT_OF_STEP")
    throw outOfStepError(editCopyFor(role, answer.nextStep), answer, answer.nextStep);
  return answer;
}

/**
 * The door change request's check, inside its transaction under the Order lock, before any write: OUT_OF_STEP, or a
 * DRAFT on a delivery batch (the sole-draft rebuild never reaches one), is a 409. Returns the invoice the change leaves as
 * it is because two invoices bill a line (W-2846, `orderInvoiceReach`).
 */
export async function assertDoorReachesInvoices(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the approve transaction
  tx: any,
  tenantId: string | null,
  orderId: string,
): Promise<string | undefined> {
  await withOrderBillingLock(tx, tenantId, orderId);
  const held: ReachLine[] = await tx.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    select: { id: true, qty: true, invoicedQty: true },
  });
  const answer = await orderInvoiceReach(tx, orderId, held, false);
  if (answer.reach === "OUT_OF_STEP")
    throw outOfStepError(editCopyFor(undefined, answer.nextStep), answer, answer.nextStep);
  const batchDraft = await tx.invoice.findFirst({
    where: { orderId, status: InvoiceStatus.DRAFT, deliveryBatchId: { not: null } },
    select: { id: true },
  });
  if (batchDraft)
    throw outOfStepError(
      OUT_OF_STEP_EDIT_COPY.staffChange,
      { reach: "OUT_OF_STEP", invoiceId: batchDraft.id },
      "CHANGE_INVOICE",
    );
  return answer.reason && answer.invoiceId;
}

/**
 * F-2 (the strict rule): the order's HIGH findings, through D's one reader (one order, tenantId explicit). Any of them
 * refuses an issue, whether or not a remainder is left to bill. The reason a refusal carries is the first of these.
 */
const REASON_ORDER: ReadonlyArray<MismatchCode> = [
  "BROKEN_LINK",
  "OVER_BILLED",
  "COUNTER_DRIFT",
  "DELIVERED_UNBILLED",
];
const reasonsInOrder = (codes: ReadonlyArray<MismatchCode>): MismatchCode[] =>
  [...codes].sort((a, b) => REASON_ORDER.indexOf(a) - REASON_ORDER.indexOf(b));

/** The ONE in-step judge, as a boolean: false = the order has a high finding (the issue gate's rule). */
export const isOrderInStep = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a tenant (transaction) client
  db: any,
  tenantId: string | null | undefined,
  orderId: string,
): Promise<boolean> => (await judgeOrderForIssue(db, tenantId as string, orderId)) === null;

/** Which rule a caller asks: the billing writers' narrow settle rule, or the issue gate's strict one (F-1, one name). */
export type InStepRule =
  | { rule: "billing"; onlyWhenRemainder?: boolean }
  | {
      rule: "issue";
      tenantId: string | null;
      message: string;
      lock?: boolean;
      /** The status the caller writes FROM: an order that moved on while it waited is the write's own CAS to settle, not this gate's. */
      whileStatus?: string;
    };

/** W-2667: the first of these drafts that bills products the order doesn't have, or more of one, to name them in the refusal. */
async function looseGoods(db: any, ids: string[]) {
  if (!ids.length) return null;
  const items = {
    include: { orderItem: { select: { status: true, qty: true } } },
    orderBy: { position: "asc" as const },
  };
  const over = ({ orderItem: line, productId, qty }: any) =>
    line ? line.status === "CANCELLED" || Number(qty) > Number(line.qty) : !!productId;
  const drafts = await db.invoice.findMany({ where: { id: { in: ids } }, include: { items } });
  const hit = drafts.find((d: any) => d.items.some(over));
  const names = hit?.items
    .filter(over)
    .map((i: any) => `"${i.description}"`)
    .join(", ");
  return hit ? { id: hit.id as string, number: hit.invoiceNumber, names } : null;
}

/**
 * B1659 F-1: THE in-step guard (the settle's old guard folded in), refusing with 409
 * ORDER_INVOICES_NEED_REVIEW and nothing written.
 * - "billing": the billing writers' own fence (SA-687: no re-bill), `invoicesNeedReview`; strict would refuse the very
 *   bill that fixes a DELIVERED_UNBILLED order.
 * - "issue": send, Email, the deposit flip's boolean form and every hand-over. `lock` takes the R-1 locks first (the
 *   DELIVERED status transaction); a read-only pre-flight passes none.
 */
export async function assertInvoicesInStep(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a tenant (transaction) client
  db: any,
  orderId: string,
  opts: InStepRule,
): Promise<void> {
  if (opts.rule === "billing") {
    if (await invoicesNeedReview(db, orderId, { onlyWhenRemainder: opts.onlyWhenRemainder }))
      throw orderInvoicesNeedReviewError();
    return;
  }
  if (opts.lock) await withOrderBillingLock(db, opts.tenantId, orderId);
  const verdict = await judgeOrderForIssue(db, opts.tenantId as string, orderId);
  if (!verdict) return;
  if (opts.whileStatus && verdict.orderStatus !== opts.whileStatus) return;
  const loose = await looseGoods(db, await leftDrafts(db, orderId, true));
  throw outOfStepError(
    loose ? `Check ${loose.names} on invoice ${loose.number}. ${opts.message}` : opts.message,
    {
      invoiceId:
        loose?.id ??
        (await pickOutOfStepInvoice(
          db,
          opts.tenantId as string,
          verdict.atFault.length > 0 ? verdict.atFault : verdict.invoices.map((i) => i.id),
        )),
      reason: reasonsInOrder(verdict.reasons)[0],
    },
  );
}

type StepInvoice = { id: string; status: string; createdAt: Date; invoiceNumber: string };

/** The invoice a refusal names: an open DRAFT first, then the newest (createdAt, then invoiceNumber). Picks an id only. */
const newestFirst = (a: StepInvoice, b: StepInvoice): number =>
  Number(b.status === InvoiceStatus.DRAFT) - Number(a.status === InvoiceStatus.DRAFT) ||
  new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() ||
  String(b.invoiceNumber).localeCompare(String(a.invoiceNumber));

/**
 * B1659 F-8 (chair ruling 07:3xZ, widened by lens-0710): which invoice an out-of-step 409 names, for EVERY reason. The
 * candidates are the invoices the high findings name (a broken link names its own), else every live invoice (a counter
 * drift or an over-bill names none); of several a DRAFT first, then the newest.
 */
export async function pickOutOfStepInvoice(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a tenant (transaction) client
  db: any,
  tenantId: string,
  candidateIds: ReadonlyArray<string>,
): Promise<string | undefined> {
  if (candidateIds.length === 0) return undefined;
  const rows: StepInvoice[] = await db.invoice.findMany({
    where: { tenantId, id: { in: [...candidateIds] } },
    select: { id: true, status: true, createdAt: true, invoiceNumber: true },
  });
  return [...rows].sort(newestFirst)[0]?.id;
}

/** True for this module's refusals and the settle's: the code they share. */
export const isOutOfStepRefusal = (err: unknown): boolean =>
  err instanceof ConflictException &&
  (err.getResponse() as { code?: string })?.code === API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW;

/**
 * The DRAFT to SENT step of an order-linked invoice refuses an out-of-step order (Finding 2 / S-9). Called on the LOCKED
 * row inside both send transactions (the dry-run snapshot, then `markSent`), so it takes no locks of its own; a re-send
 * (F-3: an issued invoice's "Email again" changes no state) and an order-less invoice pass untouched. `emailSent`: the
 * email already went out (the race), so say so.
 */
export async function assertSendInStep(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a tenant client
  db: any,
  inv: { orderId?: string | null; status: string; tenantId?: string | null },
  emailSent = false,
): Promise<void> {
  if (inv.orderId && inv.status === InvoiceStatus.DRAFT)
    await assertInvoicesInStep(db, inv.orderId, {
      rule: "issue",
      tenantId: inv.tenantId ?? null,
      message: emailSent ? OUT_OF_STEP_SEND_AFTER_EMAIL_MESSAGE : OUT_OF_STEP_SEND_MESSAGE,
    });
}

const logger = new Logger("InvoiceOrderMatch");

/**
 * F-5 (RECORD mode, path 4): driver cash finalized a DRAFT at the door. Money in hand is never refused, so when the order
 * is out of step this only reads, then writes ONE audit row (codes and ids, no names or amounts) in the caller's
 * transaction and logs one error. The flip, the payment and the status are the caller's, unchanged.
 */
export async function recordIssuedOutOfStep(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the payment transaction
  tx: any,
  tenantId: string | null | undefined,
  inv: { id: string; orderId?: string | null },
): Promise<void> {
  if (!inv.orderId || !tenantId) return;
  const verdict = await judgeOrderForIssue(tx, tenantId, inv.orderId);
  if (!verdict) return;
  const codes = reasonsInOrder(verdict.reasons);
  logger.error(
    `Invoice ${inv.id} was issued at the door out of step with order ${inv.orderId} (${codes.join(", ")})`,
  );
  await auditIssuedOutOfStep(tx, {
    invoiceId: inv.id,
    orderId: inv.orderId,
    codes: codes.join(","),
  });
}

/** The import row's refusal text (F-7): fixed wording, no names or figures. */
export const IMPORT_OUT_OF_STEP_REASON =
  "This invoice doesn't match its order yet. Update it from the order, then import again.";

/**
 * F-7 (THROW mode, the import's status sync): true when a file would move an order-linked DRAFT to another status while
 * its order is out of step. The caller is inside the locked row's transaction and refuses the ROW; the other rows go on.
 */
export async function importSyncOutOfStep(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the import row's transaction
  tx: any,
  locked: { status: string; orderId?: string | null; tenantId?: string | null } | null,
  to: string,
): Promise<boolean> {
  if (!locked?.orderId || locked.status !== InvoiceStatus.DRAFT || to === InvoiceStatus.DRAFT)
    return false;
  return !(await isOrderInStep(tx, locked.tenantId, locked.orderId));
}
