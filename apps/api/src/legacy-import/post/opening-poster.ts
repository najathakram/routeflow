import { InvoiceStatus } from "@prisma/client";
import { fromCents, roundMoney, toCents } from "@routeflow/pricing";
import { createAdvanceInTx, isReversedAdvance } from "../../customers/advance-balance-write";
import { calendarFieldStamp } from "../../common/calendar-date";
import { statusFromPayments } from "../../invoices/invoice-status";
import type { OpeningPlan, OpeningPlanCustomer, OpeningPlanItem } from "./opening-post-plan";

/**
 * IF-3c PR 24a: posts a planned opening batch as real receivables. Code only: no controller, no script and no cron
 * calls it yet; a live run waits on QB-PR4, QB-PR10, a fresh backup and the owner's yes per run.
 *
 * - One untaxed, order-less invoice per staged INVOICE item: the source date and due date, total = the open balance,
 *   one line "Balance brought forward: <number>" (no product, no tracked category), the tenant's own next number,
 *   status by the usual rule (`statusFromPayments`: Sent, or Overdue once the due day has ended).
 * - One AdvancePayment per staged CREDIT item, through the ONE advance create door (`createAdvanceInTx`).
 * - Both carry the opening marker (`legacyDocumentId`, unique per business), so a replay posts nothing: a marker that
 *   already exists is skipped, and a concurrent run that loses the unique race rolls its customer back.
 * - The unit of work is one customer in one transaction, and the batch runs in chunks of customers, so a stopped run
 *   resumes by calling it again. The reconcile gate runs INSIDE that transaction: posted invoices minus credits must
 *   equal the plan's staged net to the cent, or the customer's whole post rolls back.
 * - One batch only: any opening row the plan does not name refuses the run.
 * No in-process lock: the marker unique index and the customer's transaction are the serialization.
 */

export const DEFAULT_CHUNK_CUSTOMERS = 25;

export type OpeningPostRefusalCode = "ONE_BATCH_ONLY" | "RECONCILE_FAILED";
export class OpeningPostRefusal extends Error {
  constructor(
    readonly code: OpeningPostRefusalCode,
    message: string,
  ) {
    super(message);
  }
}

export interface OpeningPosterDeps {
  prisma: { tenantTransaction<T>(fn: (tx: any) => Promise<T>, opts?: unknown): Promise<T> };
  /** The tenant's next invoice number (`NumberingService.reserveNext("INVOICE", ...)`); reserved before the customer's transaction. */
  reserveInvoiceNumber: () => Promise<string>;
  /** The business's zone (null = UTC): an invoice due before today is Overdue on posting. */
  timeZone: string | null;
  now?: () => Date;
}

export interface PostOpeningResult {
  customersPosted: number;
  invoicesPosted: number;
  creditsPosted: number;
  /** Items whose marker already existed (a replay), never written again. */
  itemsSkipped: number;
  /** Customers a concurrent run posted first (the marker unique race), left to that run. */
  customersRaced: number;
  /** Customers still to post after this chunk; the caller calls again until 0. */
  customersRemaining: number;
}

const itemMarkers = (c: OpeningPlanCustomer) => c.items.map((i) => i.marker);
const posting = (c: OpeningPlanCustomer) =>
  !c.hold && c.customerId !== null && c.items.some((i) => i.state === "WILL_POST");
const money = (cents: number) => fromCents(cents);

/** Markers that already sit on an invoice or an advance of this business. */
async function markersOf(tx: any, tenantId: string, markers: string[]): Promise<Set<string>> {
  const where = { tenantId, legacyDocumentId: { in: markers } };
  const [inv, adv] = await Promise.all([
    tx.invoice.findMany({ where, select: { legacyDocumentId: true } }),
    tx.advancePayment.findMany({ where, select: { legacyDocumentId: true } }),
  ]);
  return new Set([...inv, ...adv].map((r: any) => r.legacyDocumentId as string));
}

/** One batch only: a marked row this plan does not name belongs to another batch (or to history posting). */
async function assertOneBatch(tx: any, tenantId: string, plan: OpeningPlan): Promise<void> {
  const known = new Set(plan.customers.flatMap(itemMarkers));
  const where = { tenantId, legacyDocumentId: { not: null } };
  const [inv, adv] = await Promise.all([
    tx.invoice.findMany({ where, select: { legacyDocumentId: true } }),
    tx.advancePayment.findMany({ where, select: { legacyDocumentId: true } }),
  ]);
  const other = [...inv, ...adv].find((r: any) => !known.has(r.legacyDocumentId));
  if (other)
    throw new OpeningPostRefusal(
      "ONE_BATCH_ONLY",
      "This business already has opening balances from another batch. Reverse that batch first.",
    );
}

/**
 * The reconcile gate for ONE customer, on the posting transaction: live (not void, not reversed) marked invoices minus
 * marked credits, in cents, against the plan's staged net. Throws, so the caller's transaction rolls back.
 */
export async function reconcileCustomerInTx(
  tx: any,
  tenantId: string,
  customer: OpeningPlanCustomer,
): Promise<number> {
  const where = {
    tenantId,
    customerId: customer.customerId,
    legacyDocumentId: { in: itemMarkers(customer) },
  };
  const [invoices, advances] = await Promise.all([
    tx.invoice.findMany({
      where: { ...where, status: { not: InvoiceStatus.VOID } },
      select: { total: true },
    }),
    tx.advancePayment.findMany({ where, select: { amount: true, reference: true } }),
  ]);
  const owed = invoices.reduce((a: number, r: any) => a + toCents(Number(r.total)), 0);
  const credits = advances
    .filter((r: any) => !isReversedAdvance(r))
    .reduce((a: number, r: any) => a + toCents(Number(r.amount)), 0);
  const net = owed - credits;
  if (net !== customer.stagedNetCents)
    throw new OpeningPostRefusal(
      "RECONCILE_FAILED",
      `Posted balances (${money(net)}) do not equal the staged net (${money(customer.stagedNetCents)}). Nothing was posted for this customer.`,
    );
  return net;
}

async function writeItem(
  deps: OpeningPosterDeps,
  tx: any,
  tenantId: string,
  customerId: string,
  item: OpeningPlanItem,
  invoiceNumber: string | null,
): Promise<void> {
  const amount = roundMoney(item.amountCents / 100);
  const docDate = calendarFieldStamp(item.docDate, "docDate");
  if (item.kind === "CREDIT") {
    await createAdvanceInTx(
      tx,
      {
        tenantId,
        customerId,
        amount,
        balance: amount,
        method: "OTHER",
        reference: `Opening credit: ${item.sourceNumber}`,
        notes: "Opening balance brought forward",
        receivedAt: docDate,
        legacyDocumentId: item.marker,
      },
      { refs: [{ type: "Customer", id: customerId }] },
    );
    return;
  }
  const dueDate = item.dueDate ? calendarFieldStamp(item.dueDate, "dueDate") : null;
  await tx.invoice.create({
    data: {
      tenantId,
      invoiceNumber,
      customerId,
      status: statusFromPayments(
        0,
        amount,
        dueDate,
        InvoiceStatus.SENT,
        deps.timeZone,
        "NOT_PAID",
        deps.now?.() ?? new Date(),
      ),
      subtotal: amount,
      taxAmount: 0,
      discount: 0,
      shippingFee: 0,
      total: amount,
      issueDate: docDate,
      dueDate,
      legacyDocumentId: item.marker,
      items: {
        create: [
          {
            tenantId,
            description: `Balance brought forward: ${item.sourceNumber}`,
            qty: 1,
            unitPrice: amount,
            taxRate: 0,
            subtotal: amount,
            position: 0,
          },
        ],
      },
    },
  });
}

/**
 * Post the next chunk of the plan: up to `maxCustomers` customers that are not held and still have WILL_POST items.
 * Re-running it after a stop, a crash or a finished batch is safe; it posts only what no marker covers.
 */
export async function postOpeningChunk(
  deps: OpeningPosterDeps,
  input: { tenantId: string; plan: OpeningPlan; maxCustomers?: number },
): Promise<PostOpeningResult> {
  const { tenantId, plan } = input;
  const result: PostOpeningResult = {
    customersPosted: 0,
    invoicesPosted: 0,
    creditsPosted: 0,
    itemsSkipped: 0,
    customersRaced: 0,
    customersRemaining: 0,
  };
  await deps.prisma.tenantTransaction((tx) => assertOneBatch(tx, tenantId, plan));
  const todo = plan.customers.filter(posting);
  const chunk = todo.slice(0, input.maxCustomers ?? DEFAULT_CHUNK_CUSTOMERS);
  result.customersRemaining = todo.length - chunk.length;

  for (const customer of chunk) {
    const customerId = customer.customerId as string;
    // The plan may be stale: what a marker already covers is skipped, and no number is reserved for it.
    const done = await deps.prisma.tenantTransaction((tx) =>
      markersOf(tx, tenantId, itemMarkers(customer)),
    );
    const fresh = customer.items.filter((i) => i.state === "WILL_POST" && !done.has(i.marker));
    result.itemsSkipped +=
      customer.items.filter((i) => i.state === "WILL_POST").length - fresh.length;
    if (fresh.length === 0) continue;
    // Reserved before the transaction (it commits on its own): a rollback leaves a gap in the series, never a held lock.
    const numbers = new Map<string, string>();
    for (const i of fresh)
      if (i.kind === "INVOICE") numbers.set(i.marker, await deps.reserveInvoiceNumber());
    try {
      await deps.prisma.tenantTransaction(async (tx) => {
        // Authoritative re-check on the locked write path: the unique index below is the last word.
        const existing = await markersOf(
          tx,
          tenantId,
          fresh.map((i) => i.marker),
        );
        for (const item of fresh) {
          if (existing.has(item.marker)) continue;
          await writeItem(deps, tx, tenantId, customerId, item, numbers.get(item.marker) ?? null);
        }
        await reconcileCustomerInTx(tx, tenantId, customer);
      });
    } catch (err: any) {
      if (err?.code === "P2002") {
        result.customersRaced += 1; // another run holds these markers; it owns the customer
        continue;
      }
      throw err;
    }
    result.customersPosted += 1;
    result.invoicesPosted += fresh.filter((i) => i.kind === "INVOICE").length;
    result.creditsPosted += fresh.filter((i) => i.kind === "CREDIT").length;
  }
  return result;
}
