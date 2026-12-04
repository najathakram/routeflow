import { ConflictException } from "@nestjs/common";
import { InvoiceStatus, UserRole } from "@prisma/client";
import type { OrderEditNextStep } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { shouldSkipInPlaceResync } from "../orders/merge-idempotency";
import { withOrderBillingLock } from "./order-billing-lock";
import { orderLineTest } from "@routeflow/pricing";
import { invoicesNeedReview } from "./invoice-partition";
import { isPreTaxDoc, partitionInvoiceLines, type KeepFacts } from "./resync-plan";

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
  preTax = false,
): ReachAnswer {
  if (invoices.length === 0) return { reach: "NO_INVOICE" };
  const isOrderLine = liveOrderLineTest(liveLines);
  const unlinked = invoices.find((i) =>
    (i.items ?? []).some((it) => !it.orderItemId && isOrderLine(it)),
  );
  if (!shouldSkipInPlaceResync(heldLines)) {
    if (partitionInvoiceLines(invoices as never, { lines: liveLines, preTax }) !== null)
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
  return { reach: "PART_IN_STEP" };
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
): Promise<ReachAnswer> {
  const invoices: ReachInvoice[] = await db.invoice.findMany({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    orderBy: [{ createdAt: "asc" }, { invoiceNumber: "asc" }],
    select: {
      id: true,
      status: true,
      order: { select: { createdAt: true } }, // the discount mode (PR-K): no new query
      items: {
        select: {
          orderItemId: true,
          productId: true,
          systemKind: true,
          description: true,
          qty: true,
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
  const preTax = isPreTaxDoc({ createdAt: (invoices[0] as any).order?.createdAt });
  return judgeOrderInvoiceReach(invoices, lines, heldLines, preTax);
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

const outOfStepError = (message: string, at?: ReachAnswer, nextStep?: OrderEditNextStep) =>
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
): Promise<ReachAnswer> {
  await withOrderBillingLock(tx, tenantId, orderId);
  const answer = await orderInvoiceReach(tx, orderId, heldLines);
  if (answer.reach === "OUT_OF_STEP")
    throw outOfStepError(editCopyFor(role, answer.nextStep), answer, answer.nextStep);
  return answer;
}

/**
 * The door change request's check, inside its transaction under the Order lock, before any write: OUT_OF_STEP, or a
 * DRAFT on a delivery batch (the sole-draft rebuild never reaches one), is a 409.
 */
export async function assertDoorReachesInvoices(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the approve transaction
  tx: any,
  tenantId: string | null,
  orderId: string,
): Promise<void> {
  await withOrderBillingLock(tx, tenantId, orderId);
  const held: ReachLine[] = await tx.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    select: { id: true, qty: true, invoicedQty: true },
  });
  const answer = await orderInvoiceReach(tx, orderId, held);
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
}

/** The ONE in-step judge, as a boolean: false = an unbilled remainder beside an unlinked order line (needs review). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a tenant (transaction) client
export const isOrderInStep = async (db: any, orderId: string): Promise<boolean> =>
  !(await invoicesNeedReview(db, orderId, { onlyWhenRemainder: true }));

/**
 * The hand-over and Send gate (decision F3 / Finding 2): the settle's own rule, `invoicesNeedReview` with
 * `onlyWhenRemainder` (an unbilled remainder beside an unlinked order line or an out-of-step counter). `lock` takes the
 * R-1 locks first (the DELIVERED status transaction); a read-only pre-flight passes none.
 */
export async function assertInvoicesInStep(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a tenant (transaction) client
  db: any,
  orderId: string,
  message: string,
  lock?: { tenantId: string | null },
): Promise<void> {
  if (lock) await withOrderBillingLock(db, lock.tenantId, orderId);
  if (await isOrderInStep(db, orderId)) return;
  const invoices: StepInvoice[] = await db.invoice.findMany({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    orderBy: [{ createdAt: "asc" }, { invoiceNumber: "asc" }],
    select: {
      id: true,
      status: true,
      createdAt: true,
      invoiceNumber: true,
      items: {
        select: {
          orderItemId: true,
          productId: true,
          systemKind: true,
          description: true,
          qty: true,
        },
      },
    },
  });
  const lines: Array<{ id: string; name: string | null; qty: unknown; invoicedQty: unknown }> =
    await db.orderItem.findMany({
      where: { orderId, status: { not: "CANCELLED" } },
      select: { id: true, name: true, qty: true, invoicedQty: true },
    });
  const at = pickOutOfStepInvoice(invoices, lines);
  throw outOfStepError(message, at);
}

type StepInvoice = ReachInvoice & { status: string; createdAt: Date; invoiceNumber: string };

/** The invoice a refusal names: an open DRAFT first, then the newest (createdAt, then invoiceNumber). Picks an id only. */
const newestFirst = (a: StepInvoice, b: StepInvoice): number =>
  Number(b.status === InvoiceStatus.DRAFT) - Number(a.status === InvoiceStatus.DRAFT) ||
  new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() ||
  String(b.invoiceNumber).localeCompare(String(a.invoiceNumber));

/**
 * B1659 chair ruling (07:3xZ): which invoice the in-step 409 names, and why. The verdict (`isOrderInStep`) is already
 * made; this only picks the id. The judge's answer gives the reason and, for an unlinked line, the offending invoices;
 * of several offenders a DRAFT first, then the newest. When the judge names none (a remainder with nothing mis-linked),
 * the order's open DRAFT (newest if several), else the newest live invoice.
 */
export function pickOutOfStepInvoice(
  invoices: ReadonlyArray<StepInvoice>,
  lines: ReadonlyArray<{ id: string; name: string | null; qty: unknown; invoicedQty: unknown }>,
): ReachAnswer | undefined {
  if (invoices.length === 0) return undefined;
  const answer = judgeOrderInvoiceReach(invoices, lines, lines);
  const ranked = [...invoices].sort(newestFirst);
  if (answer.reach !== "OUT_OF_STEP" || !answer.invoiceId)
    return { reach: "OUT_OF_STEP", invoiceId: ranked[0].id };
  if (answer.reason !== "UNLINKED_LINE") return answer;
  const isOrderLine = orderLineTest(lines);
  const offenders = ranked.filter((i) =>
    (i.items ?? []).some((it) => !it.orderItemId && isOrderLine(it)),
  );
  return { ...answer, invoiceId: (offenders[0] ?? { id: answer.invoiceId }).id };
}

/** True for this module's refusals and the settle's: the code they share. */
export const isOutOfStepRefusal = (err: unknown): boolean =>
  err instanceof ConflictException &&
  (err.getResponse() as { code?: string })?.code === API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW;

/**
 * The DRAFT to SENT step of an order-linked invoice refuses an out-of-step order (Finding 2 / S-9). Called on the LOCKED
 * row inside both send transactions (the dry-run snapshot, then `markSent`), so it takes no locks of its own; a re-send
 * and an order-less invoice pass untouched. `emailSent`: the email already went out (the race), so say so.
 */
export async function assertSendInStep(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a tenant client
  db: any,
  inv: { orderId?: string | null; status: string },
  emailSent = false,
): Promise<void> {
  if (inv.orderId && inv.status === InvoiceStatus.DRAFT)
    await assertInvoicesInStep(
      db,
      inv.orderId,
      emailSent ? OUT_OF_STEP_SEND_AFTER_EMAIL_MESSAGE : OUT_OF_STEP_SEND_MESSAGE,
    );
}
