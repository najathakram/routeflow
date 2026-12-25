import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { OrderStatus } from "@prisma/client";
import type { IssueSaleResult } from "@routeflow/types";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { LockTimeoutError, LockUnavailableError, withAdvisoryLock } from "../common/db-locks";
import { calendarDateFromIso } from "../common/calendar-date";
import { requireTenantContext } from "../common/require-tenant-context";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { orderInvoiceIssueDate } from "../invoices/invoice-issue-date";
import { INVOICE_EDIT_MOVES_STOCK_KEY, isInvoiceLed } from "../invoices/invoice-led";
import { requireIdempotencyKey } from "./counter-sale/required-idempotency-key";
import { markSaleDelivered } from "./delivered-stamp";
import type { CreateSaleDto } from "./dto/create-sale.dto";
import type { OrdersService } from "./orders.service";
import { DEAD_INVOICE_STATUSES } from "./counter-sale/counter-sale-today";
import {
  beganAsInvoiceFirstDraft,
  notAnInvoiceFirstDraft,
  savedToDeliverLater,
} from "./invoice-first-origin";
import { assertNotWaitingForStop, STOP_ORDER_SELECT } from "./invoice-issue-offer";
import { draftTermsOverrides, restampPatch } from "./invoice-first-terms";
import type { OversellSource } from "./oversell-policy";
import { oldestFirst, type SaleOptions } from "./sale-options";
import { assertSaleReplayable, keepOrderOnInvoiceFailure, sendSale } from "./sale-replay-guard";

/**
 * IF-1S.7 7a (money, API only): the invoice-first sale of an invoice-led business (`isInvoiceLed`; never the web's start mode).
 *  1. draft: `createSale` saves a DRAFT order + DRAFT invoice and moves NO stock (create() takes none for a draft);
 *  2. finalize, keyed by the draft's Idempotency-Key: the DRAFT -> PENDING promote of `changeStatus` (the one compare-and-set;
 *     stock is taken there), then `markSaleDelivered`, then the invoice is sent. Each step is skipped when already done, so a
 *     retry after a crash resumes (`assertSaleReplayable` reads a DRAFT order as unfinished, not changed).
 * Both run under ONE advisory lock, family `invoice-first-sale`, keyed `<tenantId>:<key>` (db-locks.ts), so two parallel first
 * submits of one key never both resume the sale. Send stays INSIDE it: markSent is once-only for the status, but the
 * INVOICE_SENT notice is decided from a pre-transaction read, so two parallel sends would tell the customer twice.
 * A business that is not invoice-led gets no NEW draft (400 FEATURE_MODE, nothing written); a saved, marked draft can
 * always be finalized (W-1805). A route or counter sale never comes here.
 */
export interface FinalizeAck {
  restrictionOverrides?: Array<{ lineKey: string; reason: string }>;
  warningHash?: string;
}

const FAMILY = "invoice-first-sale";

/** `run` under the (tenant, key) lock; no key, no lock (nothing can replay). A busy or unavailable lock is a retryable 409 / 503. */
export async function underKey<T>(
  tenantId: string | null,
  key: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!key) return run();
  try {
    const held = await withAdvisoryLock(
      { family: FAMILY, key: `${tenantId}:${key}`, mode: "wait" },
      run,
    );
    if (held.acquired) return held.value;
  } catch (e) {
    if (e instanceof LockTimeoutError && e.family === FAMILY)
      throw new ConflictException({
        code: API_ERROR_CODES.CONCURRENT_UPDATE,
        message: "This sale is being saved by another request. Please retry.",
      });
    if (!(e instanceof LockUnavailableError)) throw e;
  }
  throw new ServiceUnavailableException({
    code: API_ERROR_CODES.LOCK_UNAVAILABLE,
    message: "The sale lock is unavailable. Please retry.",
  });
}

/** 400 FEATURE_MODE `{ key, mode, allowed }` (the shape route-dispatch-mode.ts uses): the switch is off, so nothing is written. */
const notInvoiceLed = () =>
  new BadRequestException({
    code: API_ERROR_CODES.FEATURE_MODE,
    key: INVOICE_EDIT_MOVES_STOCK_KEY,
    mode: "off",
    allowed: ["on"],
    message: "Saving a sale as a draft applies to invoice-led businesses only",
  });

const tenantOf = (orders: OrdersService, user: JwtPayload) =>
  user.tenantId ?? orders.prisma.getTenantId() ?? null;

/** INTERNAL options of the finalize (IF-1S.R PR 3, the recurring run): `email` sends through `sendEmail` once, in place of `sendSale`. */
export interface FinalizeInternal {
  email?: boolean;
  oversellSource?: OversellSource;
  /** W-2627: the issue door's page-token check, run first under the sale lock. */
  check?: () => Promise<void>;
  /** W-2627: the order revision the issue page showed, asserted again under the order lock by the promote, the delivery and the send. */
  expectedRevision?: number;
  /** W-2860: told which new drafts this finalize built and did not send. */
  onLeftAsDraft?: (drafts: NonNullable<IssueSaleResult["leftAsDraft"]>) => void;
}

/** POST /orders/sell with `asDraft`: the draft sale of an invoice-led business; any other business rings as before. `internal`: the recurring run's. */
export async function draftInvoiceFirstSale(
  orders: OrdersService,
  dto: CreateSaleDto,
  user: JwtPayload,
  internal: Pick<
    SaleOptions,
    "sourceLines" | "priceEditAllowed" | "invoiceNotes" | "plainTerms"
  > = {},
) {
  const tenantId = tenantOf(orders, user);
  if (!(await isInvoiceLed(orders.featureConfig, tenantId))) throw notInvoiceLed();
  // W-2627: the finalize (and the invoice's Issue) finds a draft by its key, so a keyless draft could never be issued.
  requireIdempotencyKey(dto.idempotencyKey, "save a draft sale"); // 400 IDEMPOTENCY_KEY_REQUIRED
  const draft = { ...dto, asDraft: true, send: false }; // createSale refuses asDraft with a delivery now
  return underKey(tenantId, dto.idempotencyKey, () =>
    // W-1855: the typed note, else the business default, never "Order #N"; the recurring run's own `invoiceNotes` (in `internal`) wins
    orders.createSale(draft, user, {
      invoiceFirstDraft: true,
      invoiceNotes: dto.notes ?? null,
      ...internal,
    }),
  );
}

/**
 * W-1806: a draft saved days ago must not go out dated the day it was saved, so each still-DRAFT invoice is restamped onto
 * `issueDay` before the send. NOT an invoice that already holds a regulated SALE row: the excise ledger booked it with
 * `soldAt` = its issue date (invoices.service.ts:1227, writeSaleEntries) and the ledger is append-only (no function
 * re-dates a row), so moving only the invoice would leave its date and its ledger row on different days. Those drafts keep
 * the dates they were saved with, exactly as on master; which date a re-dated regulated invoice should file under is a
 * separate ruling (see the PR body). Nor a draft that was issued once and returned (W-2627): a person may have chosen its
 * dates since. Both are read only when something would move.
 */
async function restampDrafts(
  orders: OrdersService,
  db: ReturnType<OrdersService["prisma"]["forTenant"]>,
  user: JwtPayload,
  own: ReadonlyArray<Parameters<typeof restampPatch>[0] & { id: string }>,
  issueDay: Date,
  keepTypedDue: boolean,
): Promise<void> {
  const patches = own.flatMap((row) => {
    const patch = restampPatch(row, issueDay, keepTypedDue);
    return patch ? [{ id: row.id, patch }] : [];
  });
  if (patches.length === 0) return;
  const held: Array<{ invoiceId: string | null }> = await db.regulatedSalesLedger.findMany({
    where: { invoiceId: { in: patches.map((p) => p.id) }, entryType: "SALE" },
    select: { invoiceId: true },
  });
  const returned: Array<{ entityId: string | null }> = await db.auditLog.findMany({
    where: {
      entityType: "invoice",
      entityId: { in: patches.map((p) => p.id) },
      action: { in: ["invoice.reverted-to-draft", "invoice.reopened"] }, // written in the move's own tx
    },
    select: { entityId: true },
  });
  const kept = new Set([...held.map((r) => r.invoiceId), ...returned.map((r) => r.entityId)]);
  for (const { id, patch } of patches)
    if (!kept.has(id)) await orders.invoicesService.update(id, patch, user);
}

/** Finalize the draft sale stored under `key`: promote (stock), deliver now, send. Returns the primary invoice. */
export async function finalizeInvoiceFirstSale(
  orders: OrdersService,
  user: JwtPayload,
  key: string,
  ack: FinalizeAck = {},
  internal: FinalizeInternal = {},
) {
  requireTenantContext(orders.prisma);
  const tenantId = tenantOf(orders, user);
  const { expectedRevision } = internal; // W-2706: compared under the order lock at the promote, the delivery and the send
  // W-1805: no switch test here. A saved draft is finished whatever the switch says now; the marker below refuses the rest.
  return underKey(tenantId, key, async () => {
    await internal.check?.();
    const db = orders.prisma.forTenant();
    const order = await db.order.findFirst({
      where: { idempotencyKey: key },
      select: {
        ...STOP_ORDER_SELECT,
        id: true,
        orderNumber: true,
        orderDate: true,
        deliveredAt: true,
        customerId: true,
        total: true,
      },
    });
    if (!order) throw new NotFoundException("No sale was saved under this key");
    // W-2627: a sale delivered before (reverted to draft, or a crash before the send) keeps counting from that day
    const before = order.status === OrderStatus.DELIVERED ? order.deliveredAt : null;
    const now = before ?? new Date(); // W-1806: the ONE clock of this finalize: the delivery stamp, the issue day and the invoice build read it
    await assertSaleReplayable(db, order); // voided / moved on: the coded conflicts; a DRAFT is unfinished, not changed
    // Only a sale that began as an invoice-first draft (create() wrote its marker): an ordinary keyed sale is finished on its order.
    if (!(await beganAsInvoiceFirstDraft(db, order))) throw notAnInvoiceFirstDraft();
    // W-2860: a sale saved to deliver later meets what changeStatus asks before a delivery. A saved draft never did: a retry
    // that stopped after its promote must still finish.
    const deliverLater =
      order.status === OrderStatus.PENDING && (await savedToDeliverLater(db, order));
    if (deliverLater) {
      await assertNotWaitingForStop(orders.prisma, order);
      await orders.assertDeliveryCreditGate(order, user, {}, "order.dispatch");
    }
    if (order.status === OrderStatus.DRAFT)
      await orders.changeStatus(order.id, { status: OrderStatus.PENDING, ...ack }, user, {
        silent: true, // the draft's customer is told by the invoice, not by an order-confirmed push
        oversellSource: internal.oversellSource,
        expectedRevision,
      });
    if (order.status !== OrderStatus.DELIVERED)
      // a cancel, or an edit of what the page showed, since the promote wins
      await markSaleDelivered(orders.prisma, order.id, now, OrderStatus.PENDING, expectedRevision);
    // The draft's own LIVE invoices (a VOID / WRITTEN_OFF one neither gives terms nor is restamped): an invoice built here
    // takes the oldest one's terms, and a still-DRAFT one is restamped, both counted from the day createInvoiceFromOrder
    // issues on (the order date of a backdated draft, else the tenant's today): fix 3 and W-1806, R-2413/R-2414.
    const own = oldestFirst(
      await db.invoice.findMany({
        where: { orderId: order.id, status: { notIn: DEAD_INVOICE_STATUSES } },
        select: {
          id: true,
          invoiceNumber: true,
          status: true,
          terms: true,
          paymentTermsLabel: true,
          issueDate: true,
          dueDate: true,
          depositDueDate: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    );
    const issueDay = orderInvoiceIssueDate(
      order.orderDate,
      await tenantTimeZone(orders.prisma, { tenantId }),
      now,
    );
    // The restamp and the build are ONE step that can fail after the order is committed: a failure of either carries the
    // order, so the till opens it instead of retrying into a duplicate sale (R-2513 minor 3, row 466).
    const invoices = await keepOrderOnInvoiceFailure(
      order.id,
      (async () => {
        const day = calendarDateFromIso(issueDay)!;
        const stale = before
          ? own.filter((r) => !r.issueDate || calendarDateFromIso(r.issueDate)! < day)
          : own;
        await restampDrafts(orders, db, user, stale, issueDay, deliverLater);
        // returns the existing ones; builds one a crash left out
        return orders.invoicesService.createInvoiceFromOrder(
          order.id,
          undefined,
          { ...draftTermsOverrides(own, issueDay, deliverLater), invoiceNotes: null }, // W-1855: never "Order #N"
          now,
        );
      })(),
      {
        db: orders.prisma,
        order: { ...order, status: OrderStatus.DELIVERED },
        draftId: own[0]?.id,
      }, // stamped above
    );
    // W-2860: goods a voided invoice billed come back here on a new draft. A person checks that one; what was there is issued.
    const issuing = deliverLater && own.length > 0 ? own : invoices;
    if (issuing === own)
      internal.onLeftAsDraft?.(
        (invoices as Array<{ id: string; invoiceNumber: string; status: string; total: unknown }>)
          .filter((i) => i.status === "DRAFT" && !own.some((o) => o.id === i.id))
          .map(({ id, invoiceNumber, total }) => ({ id, invoiceNumber, total: Number(total) })),
      );
    let primary: unknown = null;
    for (const inv of oldestFirst(
      issuing as Array<{ id: string; status?: string; createdAt?: Date }>,
    )) {
      const sent = internal.email
        ? await orders.invoicesService.sendEmail(inv.id) // R5: one send, never both
        : await sendSale(orders.invoicesService, inv, order.id, true, { expectedRevision });
      if (primary === null) primary = sent;
    }
    return primary;
  });
}
