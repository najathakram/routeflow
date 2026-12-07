import { InvoiceStatus } from "@prisma/client";
import { computeLineSubtotal, fromCents, toCents } from "@routeflow/pricing";
import { writeAuditEvent } from "../../audit/audit-event";
import { createAdvanceInTx } from "../../customers/advance-balance-write";
import { assertRefsInTenant } from "../../common/assert-refs-in-tenant";
import { calendarFieldStamp } from "../../common/calendar-date";
import { advisoryXactLock } from "../../common/db-locks";
import { stampInvoicePositions } from "../../invoices/invoice-line-position";
import { statusFromPayments } from "../../invoices/invoice-status";
import type { PrismaService } from "../../prisma/prisma.service";
import { customersFailingBinding } from "./opening-binding";
import {
  isPostingCustomer,
  planOpeningPost,
  willPostItems,
  type OpeningPlan,
  type OpeningPlanInput,
  type OpeningPlanItem,
} from "./opening-post-plan";

/**
 * IF-3c PR 24a: posts a staged opening batch as real receivables. Code only: no controller, no script and no cron
 * calls it yet; a live run waits on QB-PR4, QB-PR10, a fresh backup and the owner's yes per run.
 *
 * - One untaxed, order-less invoice per staged INVOICE item: the source date and due date, total = the open balance,
 *   one line "Balance brought forward: <number>" (no product, no tracked category), the source number as the reference,
 *   the tenant's own next number, status by the usual rule (`statusFromPayments`: Sent, or Overdue once the due day has ended).
 * - One AdvancePayment per staged CREDIT item, through the ONE advance create door (`createAdvanceInTx`); the source
 *   number is in `notes`, never `reference` (a reference ending `:REVERSED` means a reversed advance).
 * - Both carry the opening marker (`legacyDocumentId`, unique per business), so a replay posts nothing.
 * - The plan is derived LIVE inside every chunk transaction (`deps.loadPlanInput`, then `planOpeningPost`), never taken
 *   from the caller: a customer deleted, money received since the cutover or a restaged balance changes what posts, and
 *   a marker that already exists is a POSTED item, never written again. A posted row's current total is never re-read
 *   (ruling 5), so an edited invoice cannot block a later item.
 * - The unit of work is one chunk of at most `OPENING_POST_CHUNK_ITEMS` items of ONE customer in one transaction, under
 *   the per-business `opening-items` advisory lock (cross-replica; no in-process lock). Invoice numbers are reserved
 *   INSIDE it, so a rollback burns none. A customer that fails is recorded and skipped; the run goes on.
 * - The reconcile gate reads back what THIS transaction wrote and compares each row with its item, to the cent.
 * - One batch only: any opening row the live plan does not name refuses the run.
 */

export const DEFAULT_CHUNK_CUSTOMERS = 25;
/** Ruling 3: items per chunk transaction, and its timeout. */
export const OPENING_POST_CHUNK_ITEMS = 25;
export const OPENING_POST_TX_OPTIONS = { timeout: 5000, maxWait: 2000 } as const;

export type OpeningPostRefusalCode =
  "ONE_BATCH_ONLY" | "RECONCILE_FAILED" | "BATCH_NOT_OPEN" | "BATCH_MISMATCH";
export class OpeningPostRefusal extends Error {
  constructor(
    readonly code: OpeningPostRefusalCode,
    message: string,
  ) {
    super(message);
  }
}

/** What the live loader returns: the batch's staged input as of NOW, and whether the batch may still post. */
export interface LivePlanSource {
  /** False once the batch is reversed, closed or not yet confirmed: nothing posts. */
  batchOpen: boolean;
  input: OpeningPlanInput;
}

export interface OpeningPosterDeps {
  prisma: PrismaService;
  /**
   * Reads the batch's staged rows, source amounts, removed customers, existing markers (`posted`), unapplied money since
   * the cutover and error items on `tx`. `customerId` is a hint: a loader may narrow the read to that customer.
   */
  loadPlanInput: (
    tx: any,
    q: { tenantId: string; batchId: string; customerId?: string },
  ) => Promise<LivePlanSource>;
  /** The tenant's next invoice number, reserved on the chunk's own transaction (`generateInvoiceNumber(tenantId, tx)`). */
  reserveInvoiceNumber: (tx: any) => Promise<string>;
  /** The business's zone (null = UTC): an invoice due before today is Overdue on posting. */
  timeZone: string | null;
  now?: () => Date;
}

export interface OpeningPostFailure {
  customerId: string;
  /** An `OpeningPostRefusalCode`, an `OpeningHoldCode` (held live), or TRANSACTION_TIMEOUT / UNIQUE_CONFLICT / ERROR. */
  code: string;
  message: string;
}

export interface PostOpeningResult {
  customersPosted: number;
  invoicesPosted: number;
  creditsPosted: number;
  /** Items whose marker already existed (a replay), never written again. */
  itemsSkipped: number;
  /** Items with a 0.00 balance: skipped with this reason, never posted. */
  itemsSkippedZero: number;
  /** Customers a concurrent run posted first (the marker unique race), left to that run. */
  customersRaced: number;
  /** Customers that failed or were held live: recorded, skipped, and the run went on. */
  failures: OpeningPostFailure[];
  /** Customers not tried yet after this chunk; the caller calls again until 0 (pass `failures` back as `skipCustomerIds`). */
  customersRemaining: number;
}

export interface PostOpeningInput {
  tenantId: string;
  batchId: string;
  /** Who runs it: on the credit audit rows and the run-level row. Null only for a system run. */
  actorId: string | null;
  maxCustomers?: number;
  /** Customers whose money since the cutover the operator has acknowledged (kept on the run-level audit row). */
  acknowledgedCustomerIds?: readonly string[];
  /** Customers to leave out of this call (the caller passes back the ones that failed earlier in the run). */
  skipCustomerIds?: readonly string[];
}

const money = (cents: number) => fromCents(cents);

/** The live plan, on `tx`: refuses a batch that may not post or that is not the one asked for. */
async function replan(
  deps: OpeningPosterDeps,
  tx: any,
  input: PostOpeningInput,
  customerId?: string,
): Promise<OpeningPlan> {
  const { tenantId, batchId } = input;
  const live = await deps.loadPlanInput(tx, { tenantId, batchId, customerId });
  if (!live.batchOpen)
    throw new OpeningPostRefusal("BATCH_NOT_OPEN", "This opening batch is not open for posting.");
  if (live.input.batchId !== batchId)
    throw new OpeningPostRefusal("BATCH_MISMATCH", "The loaded batch is not the one being posted.");
  // R-2485: a row posts only to a customer its CONFIRMED binding still points at, live and not the walk-in (the PR-4
  // rule, read now). A customer with a row that fails is unbound for the plan: held NO_CUSTOMER, skipped.
  const failing = await customersFailingBinding(tx, tenantId, live.input.rows);
  const rows = failing.size
    ? live.input.rows.map((r) =>
        r.customerId !== null && failing.has(r.customerId) ? { ...r, customerId: null } : r,
      )
    : live.input.rows;
  return planOpeningPost({
    ...live.input,
    rows,
    acknowledgedCustomerIds: input.acknowledgedCustomerIds ?? live.input.acknowledgedCustomerIds,
  });
}

/** One batch only: a marked row the plan does not name (by any marker form) belongs to another batch or to history posting. */
async function assertOneBatch(tx: any, tenantId: string, plan: OpeningPlan): Promise<void> {
  const known = [...new Set(plan.customers.flatMap((c) => c.items.flatMap((i) => i.markers)))];
  const marked = { tenantId, legacyDocumentId: { not: null } };
  // Counts, not lists: every marked row of the business against the marked rows the plan names (in bounded `in` lists).
  const total =
    (await tx.invoice.count({ where: marked })) +
    (await tx.advancePayment.count({ where: marked }));
  let named = 0;
  for (let i = 0; i < known.length; i += 1000) {
    const where = { tenantId, legacyDocumentId: { in: known.slice(i, i + 1000) } };
    named += (await tx.invoice.count({ where })) + (await tx.advancePayment.count({ where }));
  }
  if (total !== named)
    throw new OpeningPostRefusal(
      "ONE_BATCH_ONLY",
      "This business already has opening balances from another batch. Reverse that batch first.",
    );
}

/**
 * The reconcile gate for one chunk, on the posting transaction: each row this transaction wrote is read back and must
 * equal its item to the cent (an invoice's total, an advance's amount). Only the items being written are read, never a
 * row posted earlier. Throws, so the chunk's transaction rolls back. Returns the written net in cents.
 */
export async function reconcileWrittenInTx(
  tx: any,
  tenantId: string,
  customerId: string,
  items: readonly OpeningPlanItem[],
): Promise<number> {
  // One bounded read per item written in this transaction (at most 25), never a set read of posted rows.
  const cents = new Map<string, number>();
  for (const i of items) {
    const where = { tenantId, customerId, legacyDocumentId: i.marker };
    if (i.kind === "INVOICE") {
      const r = await tx.invoice.findFirst({ where, select: { total: true } });
      if (r) cents.set(i.marker, toCents(Number(r.total)));
    } else {
      const r = await tx.advancePayment.findFirst({ where, select: { amount: true } });
      if (r) cents.set(i.marker, toCents(Number(r.amount)));
    }
  }
  let net = 0;
  for (const i of items) {
    const got = cents.get(i.marker);
    if (got !== i.amountCents)
      throw new OpeningPostRefusal(
        "RECONCILE_FAILED",
        `Posted balance (${got === undefined ? "none" : money(got)}) does not equal the staged balance (${money(i.amountCents)}) for ${i.sourceNumber}. Nothing was posted for this customer in this step.`,
      );
    net += i.kind === "CREDIT" ? -i.amountCents : i.amountCents;
  }
  return net;
}

type ChunkOutcome =
  | { kind: "WROTE"; invoices: number; credits: number; more: boolean }
  | { kind: "DONE" }
  | { kind: "HELD"; code: string };

/**
 * One chunk of ONE customer: proves the customer belongs to the business, then in one transaction (under the business's
 * opening lock) re-plans live, writes up to 25 items, reserves their numbers, and reconciles what it wrote.
 */
async function postCustomerChunk(
  deps: OpeningPosterDeps,
  input: PostOpeningInput,
  customerId: string,
  withRunAudit: boolean,
): Promise<ChunkOutcome> {
  const { tenantId } = input;
  // Before the transaction opens (it reads on its own pooled connection): the id is a tenant row, or nothing is written.
  await assertRefsInTenant(deps.prisma, { customerIds: [customerId] });
  const actor = { userId: input.actorId, impersonatedBy: null, via: "IMPORT" } as const;
  return deps.prisma.tenantTransaction(async (tx: any): Promise<ChunkOutcome> => {
    await advisoryXactLock(tx, "legacy-import-file", `opening-items:${tenantId}`);
    const plan = await replan(deps, tx, input, customerId);
    const customer = plan.customers.find((c) => c.customerId === customerId);
    if (!customer) return { kind: "HELD", code: "NO_CUSTOMER" }; // its binding no longer holds (R-2485)
    if (!isPostingCustomer(customer))
      return customer.hold ? { kind: "HELD", code: customer.hold.code } : { kind: "DONE" };
    const all = willPostItems(customer);
    const chunk = all.slice(0, OPENING_POST_CHUNK_ITEMS);
    const now = deps.now?.() ?? new Date();
    let invoices = 0;
    let credits = 0;
    for (const item of chunk) {
      const amount = money(item.amountCents);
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
            notes: `Opening balance brought forward: ${item.sourceNumber}`,
            receivedAt: docDate,
            legacyDocumentId: item.marker,
          },
          { refs: [{ type: "Customer", id: customerId }], via: "IMPORT", actor },
        );
        credits += 1;
        continue;
      }
      const dueDate = item.dueDate ? calendarFieldStamp(item.dueDate, "dueDate") : null;
      const line = {
        tenantId,
        description: `Balance brought forward: ${item.sourceNumber}`,
        qty: 1,
        unitPrice: amount,
        taxRate: 0,
        subtotal: computeLineSubtotal({ unitPrice: amount, qty: 1 }),
      };
      stampInvoicePositions([line]);
      await tx.invoice.create({
        data: {
          tenantId,
          invoiceNumber: await deps.reserveInvoiceNumber(tx),
          referenceNumber: item.sourceNumber,
          customerId,
          status: statusFromPayments(
            0,
            amount,
            dueDate,
            InvoiceStatus.SENT,
            deps.timeZone,
            "NOT_PAID",
            now,
          ),
          subtotal: line.subtotal,
          taxAmount: 0,
          discount: 0,
          shippingFee: 0,
          total: amount,
          issueDate: docDate,
          dueDate,
          legacyDocumentId: item.marker,
          lineGrouping: null, // a posted opening balance is never grouped (as the historical import)
          items: { create: [line] },
        },
      });
      invoices += 1;
    }
    await reconcileWrittenInTx(tx, tenantId, customerId, chunk);
    if (withRunAudit)
      await writeAuditEvent(tx, {
        tenantId,
        action: "import.opening-posted",
        entity: { type: "tenant", id: tenantId },
        actor,
        before: null,
        after: {
          batchId: plan.batchId,
          cutoverDate: plan.cutoverDate,
          acknowledgedCustomerIds: [...(input.acknowledgedCustomerIds ?? [])],
        },
        refs: [],
      });
    return { kind: "WROTE", invoices, credits, more: all.length > chunk.length };
  }, OPENING_POST_TX_OPTIONS);
}

/** True only for the unique-index race on the marker: any other collision (an invoice number) is an error. */
export function isMarkerRace(err: any): boolean {
  if (err?.code !== "P2002") return false;
  try {
    return JSON.stringify(err.meta ?? {}).includes("legacyDocumentId");
  } catch {
    return false;
  }
}

function failureOf(customerId: string, err: any): OpeningPostFailure {
  const code =
    err instanceof OpeningPostRefusal
      ? err.code
      : err?.code === "P2028"
        ? "TRANSACTION_TIMEOUT"
        : err?.code === "P2002"
          ? "UNIQUE_CONFLICT"
          : "ERROR";
  return { customerId, code, message: String(err?.message ?? err).slice(0, 300) };
}

/**
 * Post the next chunk of the live plan: up to `maxCustomers` customers that are not held and still have WILL_POST
 * items. Re-running it after a stop, a crash or a finished batch is safe; it posts only what no marker covers, and each
 * call makes progress with no new plan from the caller.
 */
export async function postOpeningChunk(
  deps: OpeningPosterDeps,
  input: PostOpeningInput,
): Promise<PostOpeningResult> {
  const result: PostOpeningResult = {
    customersPosted: 0,
    invoicesPosted: 0,
    creditsPosted: 0,
    itemsSkipped: 0,
    itemsSkippedZero: 0,
    customersRaced: 0,
    failures: [],
    customersRemaining: 0,
  };
  const plan = await deps.prisma.tenantTransaction(async (tx: any) => {
    const live = await replan(deps, tx, input);
    await assertOneBatch(tx, input.tenantId, live);
    return live;
  }, OPENING_POST_TX_OPTIONS);
  const skip = new Set(input.skipCustomerIds ?? []);
  const todo = plan.customers.filter(
    (c) => isPostingCustomer(c) && !skip.has(c.customerId as string),
  );
  const chunk = todo.slice(0, input.maxCustomers ?? DEFAULT_CHUNK_CUSTOMERS);
  result.customersRemaining = todo.length - chunk.length;
  result.itemsSkippedZero = plan.customers
    .filter((c) => !c.hold)
    .flatMap((c) => c.items)
    .filter((i) => i.state === "ZERO_AMOUNT").length;
  result.itemsSkipped = plan.customers
    .flatMap((c) => c.items)
    .filter((i) => i.state === "POSTED").length;

  let runAuditWritten = false;
  for (const planned of chunk) {
    const customerId = planned.customerId as string;
    let wrote = false;
    // Each pass writes at least one item or ends the customer; the bound is a backstop, never the exit.
    const passes = Math.ceil(planned.items.length / OPENING_POST_CHUNK_ITEMS) + 2;
    for (let pass = 0; pass < passes; pass++) {
      let out: ChunkOutcome;
      try {
        out = await postCustomerChunk(deps, input, customerId, !runAuditWritten);
      } catch (err: any) {
        if (isMarkerRace(err)) result.customersRaced += 1;
        else result.failures.push(failureOf(customerId, err));
        break;
      }
      if (out.kind === "HELD") {
        result.failures.push({
          customerId,
          code: out.code,
          message: "Held when re-checked live; nothing more was posted for this customer.",
        });
        break;
      }
      if (out.kind === "DONE") break;
      wrote = true;
      runAuditWritten = true;
      result.invoicesPosted += out.invoices;
      result.creditsPosted += out.credits;
      if (!out.more) break;
    }
    if (wrote) result.customersPosted += 1;
  }
  return result;
}
