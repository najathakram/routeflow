import { randomUUID } from "crypto";
import { InvoiceStatus } from "@prisma/client";
import { computeLineSubtotal, fromCents, toCents } from "@routeflow/pricing";
import { writeAuditEvent } from "../../audit/audit-event";
import type { AuditActor } from "../../audit/request-actor";
import { createAdvanceInTx } from "../../customers/advance-balance-write";
import { assertRefsInTenant } from "../../common/assert-refs-in-tenant";
import { calendarFieldStamp } from "../../common/calendar-date";
import { advisoryXactLock } from "../../common/db-locks";
import { stampInvoicePositions } from "../../invoices/invoice-line-position";
import { statusFromPayments } from "../../invoices/invoice-status";
import type { PrismaService } from "../../prisma/prisma.service";
import { customersFailingBinding, lockLiveCustomer } from "./opening-binding";
import {
  markerCandidates,
  OPENING_POSTED_ENTITY_TYPES,
  OPENING_POSTED_SOURCE,
} from "./opening-marker";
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
 * - The unit of work is ONE WHOLE customer in one transaction (never split across transactions, so a failure leaves
 *   none of its rows), under the per-business `opening-items` advisory lock (cross-replica; no in-process lock). The
 *   customer's row is share-locked inside it (live, not walk-in). Invoice numbers are reserved INSIDE it, so a rollback
 *   burns none. A customer that fails is recorded and skipped; the run goes on. A timeout ends the call (status
 *   TIMEOUT) with the earlier customers kept; a re-call resumes.
 * - "Posted" is also recorded durably: an `ImportExternalRef` per posted item, written in the same transaction (see
 *   `OPENING_POSTED_SOURCE`). A ref for an item's marker means ALREADY_POSTED (counted, never re-posted), also after
 *   the invoice or credit was deleted.
 * - Audit: each customer's posting transaction writes its own `import.opening-posted` row (a failed insert rolls the
 *   customer back): the call's id, the actor and impersonator, the acknowledgement it used and where it came from
 *   (the caller or the batch), the documents posted and their amounts. A replay posts nothing and writes none.
 * - The reconcile gate reads back what THIS transaction wrote and compares each row with its item, to the cent.
 * - One batch only: any opening row the live plan does not name refuses the run.
 */

export const DEFAULT_CHUNK_CUSTOMERS = 25;
/** Ruling 3: the transaction budget for a customer of up to this many items; a bigger customer adds time per item. */
export const OPENING_POST_CHUNK_ITEMS = 25;
export const OPENING_POST_TX_OPTIONS = { timeout: 5000, maxWait: 2000 } as const;
/** One customer is one transaction whatever its size: 250 ms more per item beyond `OPENING_POST_CHUNK_ITEMS`. */
export const openingTxOptions = (items: number) => ({
  maxWait: OPENING_POST_TX_OPTIONS.maxWait,
  timeout: OPENING_POST_TX_OPTIONS.timeout + 250 * Math.max(0, items - OPENING_POST_CHUNK_ITEMS),
});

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
   * the cutover and error items on `tx`. `customerId` is a hint: a loader may narrow the read to that customer
   * (a loader MUST narrow when `customerId` is given: each customer's transaction re-reads what it returns, inside the
   * 5 s budget, so a loader that returns the whole batch makes a big business time out; the entry-point PR pins this).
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
  /** Customers not tried yet after this call; 0 with status DONE ends the run. */
  customersRemaining: number;
  /** Every customer of the plan this call did not post, with the reason (never a bare DONE). */
  notPosted: OpeningNotPosted[];
  /** MORE: call again with `runState`; DONE: the run is over; TIMEOUT: stopped on a timeout, progress kept, call again later. */
  status: "MORE" | "DONE" | "TIMEOUT";
  /** The run so far: pass it back unchanged on the next call, so a customer that failed is never tried again in this run. */
  runState: OpeningRunState;
}

/** What a run carries between calls: the customers that failed or were held live. A re-call never loops on them. */
export interface OpeningRunState {
  failedCustomerIds: string[];
  /** Why each failed customer was set aside (TIMEOUT after two consecutive timeouts, else the failure code). */
  failedReasons?: Record<string, string>;
  /** Timeouts per customer so far in this run; the second one in a row sets the customer aside. */
  timeouts?: Record<string, number>;
}

/** A customer of the plan that this call did not post, and why. */
export interface OpeningNotPosted {
  customerId: string | null;
  /** The file's customer text(s), so an unbound group can be told apart. */
  sourceCustomerKeys?: string[];
  /** The hold's amount in cents, when it has one. */
  amountCents?: number;
  /**
   * ONE code: ALREADY_POSTED, NOT_IN_BATCH, a hold code (NO_CUSTOMER, MONEY_SINCE_CUTOVER, CUSTOMER_REMOVED ...),
   * ZERO_AMOUNT, NOTHING_TO_POST, TIMEOUT (first timeout, tried again next call), FAILED (set aside, see `reason`),
   * NOT_TRIED (the call stopped before it) or BUSY (another call posted or holds it).
   */
  code: string;
  /** For FAILED: the failure code or TIMEOUT. */
  reason?: string;
  message: string;
}

export interface PostOpeningInput {
  tenantId: string;
  batchId: string;
  /** Who runs it, from the request identity (`auditActorOf(user, "IMPORT")`): impersonation and support ids included. */
  actor: AuditActor;
  maxCustomers?: number;
  /** Customers whose money since the cutover the operator has acknowledged (kept on the run-level audit row). */
  acknowledgedCustomerIds?: readonly string[];
  /** The `runState` the previous call of this run returned (absent on the first call). */
  runState?: OpeningRunState;
}

const money = (cents: number) => fromCents(cents);

/** The live plan, on `tx`: refuses a batch that may not post or that is not the one asked for. */
async function replan(
  deps: OpeningPosterDeps,
  tx: any,
  input: PostOpeningInput,
  customerId?: string,
): Promise<{ plan: OpeningPlan; acknowledged: string[]; ackSource: "caller" | "batch" }> {
  const { tenantId, batchId } = input;
  const live = await deps.loadPlanInput(tx, { tenantId, batchId, customerId });
  if (!live.batchOpen)
    throw new OpeningPostRefusal("BATCH_NOT_OPEN", "This opening batch is not open for posting.");
  if (live.input.batchId !== batchId)
    throw new OpeningPostRefusal("BATCH_MISMATCH", "The loaded batch is not the one being posted.");
  // B3: an item whose posted-ref exists is POSTED, whether or not its invoice or credit still exists.
  const refd = await postedByRef(tx, tenantId, live.input.rows);
  if (refd.size) {
    const posted = new Map(live.input.posted);
    for (const m of refd) if (!posted.has(m)) posted.set(m, "POSTED");
    live.input = { ...live.input, posted };
  }
  // R-2485: a row posts only to a customer its CONFIRMED binding still points at, live and not the walk-in (the PR-4
  // rule, read now). A customer with a row that fails is unbound for the plan: held NO_CUSTOMER, skipped.
  const failing = await customersFailingBinding(tx, tenantId, live.input.rows);
  const rows = failing.size
    ? live.input.rows.map((r) =>
        r.customerId !== null && failing.has(r.customerId) ? { ...r, customerId: null } : r,
      )
    : live.input.rows;
  // The acknowledgements the plan USES: the caller's, else the ones the batch carries. The run row records these.
  const acknowledged = [
    ...(input.acknowledgedCustomerIds ?? live.input.acknowledgedCustomerIds ?? []),
  ];
  return {
    plan: planOpeningPost({ ...live.input, rows, acknowledgedCustomerIds: acknowledged }),
    acknowledged,
    ackSource: input.acknowledgedCustomerIds ? "caller" : "batch",
  };
}

/** The markers (any form) among these rows that already have a posted-ref, in bounded `in` lists. */
async function postedByRef(
  tx: any,
  tenantId: string,
  rows: readonly OpeningPlanInput["rows"][number][],
): Promise<Set<string>> {
  const all = [...new Set(rows.flatMap((r) => markerCandidates(r)))];
  const found = new Set<string>();
  for (let i = 0; i < all.length; i += 1000) {
    const refs: Array<{ externalId: string }> = await tx.importExternalRef.findMany({
      where: {
        tenantId,
        externalSource: OPENING_POSTED_SOURCE,
        entityType: { in: [...OPENING_POSTED_ENTITY_TYPES] },
        externalId: { in: all.slice(i, i + 1000) },
      },
      select: { externalId: true },
    });
    for (const r of refs) found.add(r.externalId);
  }
  return found;
}

/** Writes the item's posted-ref on the posting transaction; the unique index refuses a second one. */
const writePostedRef = (
  tx: any,
  tenantId: string,
  entityType: (typeof OPENING_POSTED_ENTITY_TYPES)[number],
  entityId: string,
  marker: string,
) =>
  tx.importExternalRef.create({
    data: {
      tenantId,
      entityType,
      entityId,
      externalSource: OPENING_POSTED_SOURCE,
      externalId: marker,
    },
  });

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
  | { kind: "WROTE"; invoices: number; credits: number }
  | { kind: "DONE" }
  | { kind: "HELD"; code: string };

/**
 * One WHOLE customer: proves the customer belongs to the business, then in one transaction (under the business's
 * opening lock) share-locks the customer's row, re-plans live, writes every WILL_POST item, reserves their numbers,
 * reconciles what it wrote. Any failure rolls the customer back whole.
 */
async function postCustomerChunk(
  deps: OpeningPosterDeps,
  input: PostOpeningInput,
  customerId: string,
  itemCount: number,
  callId: string,
): Promise<ChunkOutcome> {
  const { tenantId, actor } = input;
  // Before the transaction opens (it reads on its own pooled connection): the id is a tenant row, or nothing is written.
  await assertRefsInTenant(deps.prisma, { customerIds: [customerId] });
  return deps.prisma.tenantTransaction(async (tx: any): Promise<ChunkOutcome> => {
    await advisoryXactLock(tx, "legacy-import-file", `opening-items:${tenantId}`);
    // M3: live and not walk-in, under a share lock held to the end of this transaction.
    if (!(await lockLiveCustomer(tx, tenantId, customerId)))
      return { kind: "HELD", code: "NO_CUSTOMER" };
    const { plan, acknowledged, ackSource } = await replan(deps, tx, input, customerId);
    const customer = plan.customers.find((c) => c.customerId === customerId);
    if (!customer) return { kind: "HELD", code: "NO_CUSTOMER" }; // its binding no longer holds (R-2485)
    if (!isPostingCustomer(customer))
      return customer.hold ? { kind: "HELD", code: customer.hold.code } : { kind: "DONE" };
    const all = willPostItems(customer);
    const now = deps.now?.() ?? new Date();
    let invoices = 0;
    let credits = 0;
    const documents: Array<{ sourceNumber: string; kind: string; amountCents: number }> = [];
    for (const item of all) {
      documents.push({
        sourceNumber: item.sourceNumber,
        kind: item.kind,
        amountCents: item.amountCents,
      });
      const amount = money(item.amountCents);
      const docDate = calendarFieldStamp(item.docDate, "docDate");
      if (item.kind === "CREDIT") {
        // W-1503 K2a: the user who ran the import (a platform admin acting directly has no tenant user: its own id).
        // Neither is a programming error: refuse before any row, never stamp a made-up id.
        const importerId = actor.userId ?? actor.impersonatedBy;
        if (!importerId) {
          throw new Error("PAYMENT_RECORDER_REQUIRED: the opening import has no acting user");
        }
        const advance = await createAdvanceInTx(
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
          { via: "IMPORT", userId: importerId },
          { refs: [{ type: "Customer", id: customerId }], via: "IMPORT", actor },
        );
        await writePostedRef(tx, tenantId, "PAYMENT", advance.id, item.marker);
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
      const created = await tx.invoice.create({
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
      await writePostedRef(tx, tenantId, "INVOICE", created.id, item.marker);
      invoices += 1;
    }
    await reconcileWrittenInTx(tx, tenantId, customerId, all);
    // R-2533 B1: the audit row commits or rolls back with this customer's money (a failed insert rolls the customer back).
    await writeAuditEvent(tx, {
      tenantId,
      action: "import.opening-posted",
      entity: { type: "tenant", id: tenantId },
      actor,
      before: null,
      after: {
        callId,
        batchId: plan.batchId,
        cutoverDate: plan.cutoverDate,
        customerId,
        acknowledgedCustomerIds: acknowledged.includes(customerId) ? [customerId] : [],
        acknowledgementSource: ackSource,
        invoicesPosted: invoices,
        creditsPosted: credits,
        // The audit meta is capped at 2,000 values: a big customer lists its first 100 documents and the count of the rest.
        documents: documents.slice(0, 100),
        moreDocuments: Math.max(0, documents.length - 100),
      },
      refs: [],
    });
    return { kind: "WROTE", invoices, credits };
  }, openingTxOptions(itemCount));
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
  const callId = randomUUID();
  const failed = new Set(input.runState?.failedCustomerIds ?? []);
  const reasons: Record<string, string> = { ...(input.runState?.failedReasons ?? {}) };
  const timeouts: Record<string, number> = { ...(input.runState?.timeouts ?? {}) };
  const result: PostOpeningResult = {
    customersPosted: 0,
    invoicesPosted: 0,
    creditsPosted: 0,
    itemsSkipped: 0,
    itemsSkippedZero: 0,
    customersRaced: 0,
    failures: [],
    customersRemaining: 0,
    notPosted: [],
    status: "DONE",
    runState: { failedCustomerIds: [...failed], failedReasons: reasons, timeouts },
  };
  let plan: OpeningPlan;
  try {
    plan = await deps.prisma.tenantTransaction(async (tx: any) => {
      // R-2534 M2: the one-batch check runs under the business's opening lock, as the posts do.
      await advisoryXactLock(tx, "legacy-import-file", `opening-items:${input.tenantId}`);
      const live = await replan(deps, tx, input);
      await assertOneBatch(tx, input.tenantId, live.plan);
      return live.plan;
    }, OPENING_POST_TX_OPTIONS);
  } catch (err: any) {
    // M1: a timeout reading the plan ends the call with a coded result; nothing was written, a re-call resumes.
    if (err?.code === "P2028") {
      result.status = "TIMEOUT";
      return result;
    }
    throw err;
  }
  const todo = plan.customers.filter(
    (c) => isPostingCustomer(c) && !failed.has(c.customerId as string),
  );
  const chunk = todo.slice(0, input.maxCustomers ?? DEFAULT_CHUNK_CUSTOMERS);
  result.itemsSkippedZero = plan.customers
    .filter((c) => !c.hold)
    .flatMap((c) => c.items)
    .filter((i) => i.state === "ZERO_AMOUNT").length;
  result.itemsSkipped = plan.customers
    .flatMap((c) => c.items)
    .filter((i) => i.state === "POSTED").length;
  const info = (c: (typeof plan.customers)[number]) => ({
    customerId: c.customerId,
    sourceCustomerKeys: c.sourceCustomerKeys,
    ...(c.hold?.amountCents !== undefined ? { amountCents: c.hold.amountCents } : {}),
  });
  // Every batch customer this call does not post, each with ONE code.
  if (plan.customers.length === 0)
    result.notPosted.push({
      customerId: null,
      code: "NOT_IN_BATCH",
      message: "No staged opening items were found for this business and batch.",
    });
  for (const c of plan.customers) {
    if (isPostingCustomer(c)) {
      if (failed.has(c.customerId as string))
        result.notPosted.push({
          ...info(c),
          code: "FAILED",
          reason: reasons[c.customerId as string] ?? "FAILED",
          message: "Set aside earlier in this run.",
        });
      continue;
    }
    // R-2533 B2: a customer with items already posted reports ALREADY_POSTED before any hold: an operator must never be
    // told to acknowledge or key in a balance that is already on the books. A part-posted customer that is held says so.
    const left = willPostItems(c).length;
    const postedItems = c.items.some((i) => i.state === "POSTED");
    const reversed = c.items.some((i) => i.state === "REVERSED");
    if (left === 0 && (postedItems || reversed)) {
      result.notPosted.push({
        ...info(c),
        code: "ALREADY_POSTED",
        message: postedItems
          ? "Every item of this customer is already posted."
          : "Every item of this customer was posted and then reversed; none is posted again.",
      });
      continue;
    }
    const code = c.hold
      ? c.hold.code
      : c.items.some((i) => i.state === "ZERO_AMOUNT")
        ? "ZERO_AMOUNT"
        : "NOTHING_TO_POST";
    result.notPosted.push({
      ...info(c),
      code,
      message: postedItems
        ? `Part of this customer is posted; the rest is held: ${code}.`
        : `Not posted: ${code}.`,
    });
  }

  const postedIds = new Set<string>();
  /** What happened to each customer of `todo` that did not post in this call. */
  const outcome = new Map<string, OpeningNotPosted>();
  for (const planned of chunk) {
    const customerId = planned.customerId as string;
    let out: ChunkOutcome;
    try {
      out = await postCustomerChunk(deps, input, customerId, planned.items.length, callId);
    } catch (err: any) {
      if (isMarkerRace(err)) {
        result.customersRaced += 1;
        outcome.set(customerId, {
          ...info(planned),
          code: "BUSY",
          message: "Another run posted this customer first.",
        });
        continue;
      }
      const f = failureOf(customerId, err);
      result.failures.push(f);
      if (f.code === "TRANSACTION_TIMEOUT") {
        timeouts[customerId] = (timeouts[customerId] ?? 0) + 1;
        if (timeouts[customerId] < 2) {
          // M1: the first timeout ends the call. The customer is NOT set aside (a re-call resumes it); the earlier
          // ones stay posted.
          result.status = "TIMEOUT";
          outcome.set(customerId, {
            ...info(planned),
            code: "TIMEOUT",
            message: "Timed out; it is tried again on the next call.",
          });
          break;
        }
        // R-2517 P2: the second timeout in a row sets this customer aside so the ones after it can post.
        reasons[customerId] = "TIMEOUT";
      } else {
        reasons[customerId] = f.code;
      }
      failed.add(customerId);
      outcome.set(customerId, {
        ...info(planned),
        code: "FAILED",
        reason: reasons[customerId],
        message: f.message,
      });
      continue;
    }
    if (out.kind === "HELD") {
      result.failures.push({
        customerId,
        code: out.code,
        message: "Held when re-checked live; nothing was posted for this customer.",
      });
      reasons[customerId] = out.code;
      failed.add(customerId);
      outcome.set(customerId, {
        ...info(planned),
        code: out.code,
        message: "Held when re-checked live.",
      });
    } else if (out.kind === "DONE") {
      // The live re-plan found nothing left: another call posted this customer while this one waited.
      outcome.set(customerId, {
        ...info(planned),
        code: "BUSY",
        message: "Another call posted this customer first.",
      });
    } else {
      result.customersPosted += 1;
      result.invoicesPosted += out.invoices;
      result.creditsPosted += out.credits;
      postedIds.add(customerId);
    }
  }
  let remaining = 0;
  for (const c of todo) {
    const id = c.customerId as string;
    if (postedIds.has(id)) continue;
    const o = outcome.get(id) ?? {
      ...info(c),
      code: "NOT_TRIED",
      message: "The call stopped before reaching this customer.",
    };
    result.notPosted.push(o);
    // Customers that need another call: not tried, or timed out once. Failed, held and busy ones do not.
    if (o.code === "NOT_TRIED" || o.code === "TIMEOUT") remaining += 1;
  }
  // The run state stays bounded: only customers of this plan that did not post (a posted one has nothing left to carry).
  const live = new Set(
    plan.customers
      .map((c) => c.customerId)
      .filter((id): id is string => id !== null && !postedIds.has(id)),
  );
  const keep = (rec: Record<string, any>) =>
    Object.fromEntries(Object.entries(rec).filter(([id]) => live.has(id)));
  result.runState = {
    failedCustomerIds: [...failed].filter((id) => live.has(id)),
    failedReasons: keep(reasons),
    timeouts: keep(timeouts),
  };
  result.customersRemaining = remaining;
  if (result.status !== "TIMEOUT") result.status = remaining > 0 ? "MORE" : "DONE";
  return result;
}
