/**
 * B1116: the staff order detail's `invoicesNeedReview` field — an office-visible "Invoices need
 * review" signal, so staff see an order whose invoices no longer match its lines BEFORE Mark
 * Delivered / Generate Invoice answers 409 ORDER_INVOICES_NEED_REVIEW. Kept out of
 * orders.service.ts (size ratchet).
 *
 *  - ON/OFF comes from #3216's derived `invoicesNeedReview(db, orderId)` — the very predicate
 *    the billing writers' guard uses — so the badge can never disagree with the 409 and clears by
 *    itself once staff fix the invoices. That predicate is never widened (it also gates
 *    createPartialFromOrder). ONE other case flags (SA-1098 A-3, SA-E217): while the predicate is
 *    false, a driver's stop completion that LEFT A LINE OFF every draft (audit row `meta.kind`
 *    `line-left-off`) and a delivered live line still on no non-void invoice. That line has invoiced
 *    0 and billed 0, so the predicate cannot see it; this flag clears itself once the line is billed.
 *  - B1659 PR-D (class sweep S-29): while both are false, the shared out-of-step predicate
 *    (`orderInvoiceMismatch` in @routeflow/pricing, read through out-of-step-finder.ts) also flags, with NO audit-row gate: a lost
 *    invoice-line link, a counter drift, over-billing, or a delivered line not billed. Read live, nothing is written.
 *  - STAFF ONLY, failing closed: an OPERATOR or TENANT_ADMIN who is not the buyer principal. A
 *    buyer, a customer, a driver, or a buyer pseudo-user wearing role OPERATOR (`type: "BUYER"`,
 *    how the buyer routes skip a userId lookup) gets NO field and NO extra query.
 *  - `flaggedAtStop` is decoration: when a driver's stop completion left an ORDER_INVOICES_NEED_REVIEW
 *    audit row, the latest one (tenant-scoped, by the (entityType, entityId) index) names who and when.
 *    It never changes `flagged`, and any failure reading it just leaves it out.
 *  - Advisory: a failing check never fails the order read — the field is simply absent.
 *
 * Cost (staff read only): the predicate is 3 indexed statements (Invoice.orderId, InvoiceItem.invoiceId,
 * OrderItem.orderId), and only a FLAGGED order adds the audit read (AuditLog entityType+entityId) and a
 * user primary-key read.
 */
import { Logger } from "@nestjs/common";
import { OrderStatus, UserRole } from "@prisma/client";
import type { OrderInvoicesNeedReview } from "@routeflow/types";
import { DELIVERED_STATUSES } from "./order-pd-quantities";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  DRAFT_NOT_RESTATED_KIND,
  DRAFT_NOT_RESTATED_MESSAGE,
  LINE_LEFT_OFF_KIND,
  ORDER_INVOICES_NEED_REVIEW_MESSAGE,
  invoicesNeedReview,
} from "../invoices/invoice-partition";
import { MISMATCH_SEVERITY } from "@routeflow/pricing";
import { findOutOfStepOrders, type OutOfStepReader } from "../invoices/out-of-step-finder";
import { leftDrafts } from "../invoices/split-draft-reconcile";
import { COMPLETABLE } from "../invoices/pickup-due";
import type { InvoicesService } from "../invoices/invoices.service";
import { QTY_EPSILON } from "./merge-idempotency";
import type { OrderInvoiceHeldField, OrderPickupDueField } from "@routeflow/types";

/**
 * Why the office is asked to look when delivered quantity isn't (fully) on an invoice: a line left off by a stop, or a
 * line billed in part. True of both, and it names no control (the web page supplies the action; B1659).
 */
export const ORDER_LINE_LEFT_OFF_MESSAGE =
  "Part of what was delivered on this order isn't on an invoice yet.";

/**
 * The audit action a driver's stop completion writes when it leaves an order's invoices for review.
 * It is spelled exactly like the 409 code, so it goes through the same named constant (the
 * error-code parity spec forbids a bare literal of it anywhere in production source).
 */
export const ORDER_INVOICES_NEED_REVIEW_AUDIT_ACTION = API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW;

/** `meta.context` of the row the driver stop-completion path writes (invoices/delivered-reconcile.ts). */
export const STOP_COMPLETION_CONTEXT = "stop-completion";

const logger = new Logger("OrderInvoicesReview");

/** The office roles that see the field. Fails closed: the buyer principal never does, whatever its role. */
export function seesInvoicesNeedReview(user: Pick<JwtPayload, "role" | "type">): boolean {
  return (
    user.type !== "BUYER" &&
    (user.role === UserRole.OPERATOR || user.role === UserRole.TENANT_ADMIN)
  );
}

interface AuditUserReader {
  auditLog: {
    findFirst(args: {
      where: {
        tenantId: string;
        action: string;
        entityType: string;
        entityId: string;
        meta?: { path: string[]; equals: string };
      };
      orderBy: { createdAt: "desc" };
      select: { userId: true; createdAt: true; meta: true };
    }): Promise<{ userId: string | null; createdAt: Date; meta: unknown } | null>;
  };
  orderItem: {
    findMany(args: {
      where: { orderId: string; status: { not: "CANCELLED" }; deliveredQty?: { gt: 0 } };
      select: { id: true; deliveredQty?: true };
    }): Promise<Array<{ id: string; deliveredQty?: unknown }>>;
  };
  invoiceItem: {
    findMany(args: {
      where: { orderItemId: { in: string[] }; invoice: { status: { not: "VOID" } | "DRAFT" } };
      select: { orderItemId: true; qty?: true };
    }): Promise<Array<{ orderItemId: string | null; qty?: unknown }>>;
  };
  user: {
    findFirst(args: {
      where: { id: string; tenantId: string };
      select: { username: true; driver: { select: { contactName: true } } };
    }): Promise<{ username: string; driver: { contactName: string | null } | null } | null>;
  };
}

/** Who flagged the order at a stop, and when — from the latest tenant-scoped audit row, or undefined. */
async function flaggedAtStop(
  db: AuditUserReader,
  order: { id: string; tenantId?: string | null },
): Promise<OrderInvoicesNeedReview["flaggedAtStop"]> {
  // No tenant on the order row means no way to scope the read: leave the detail out (fail closed).
  if (!order.tenantId) return undefined;
  try {
    const row = await db.auditLog.findFirst({
      where: {
        tenantId: order.tenantId,
        action: ORDER_INVOICES_NEED_REVIEW_AUDIT_ACTION,
        entityType: "order",
        entityId: order.id,
      },
      orderBy: { createdAt: "desc" },
      select: { userId: true, createdAt: true, meta: true },
    });
    // Only the stop-completion writer's row says "at a stop": the newest row decides, and any other
    // context (or none) shows no stop line. No name is resolved for a row that will not be shown.
    const context = (row?.meta as { context?: unknown } | null | undefined)?.context;
    if (!row?.userId || context !== STOP_COMPLETION_CONTEXT) return undefined;
    const who = await db.user.findFirst({
      where: { id: row.userId, tenantId: order.tenantId },
      select: { username: true, driver: { select: { contactName: true } } },
    });
    if (!who) return undefined;
    return { by: who.driver?.contactName?.trim() || who.username, at: row.createdAt.toISOString() };
  } catch (err) {
    logger.warn(`flaggedAtStop for order ${order.id} skipped: ${(err as Error)?.message ?? err}`);
    return undefined;
  }
}

/**
 * SA-E217: did a driver's stop completion leave a delivered line off every draft, and is it still on no
 * non-void invoice? Only a row of that kind counts (`meta.kind`, not the note's text); the audit read is
 * the one cheap indexed read, and the line reads run only when such a row exists.
 */
async function lineLeftOff(
  db: AuditUserReader,
  order: { id: string; tenantId?: string | null },
): Promise<boolean> {
  // No tenant on the order row means no way to scope the read: say nothing (fail closed).
  if (!order.tenantId) return false;
  const row = await db.auditLog.findFirst({
    where: {
      tenantId: order.tenantId,
      action: ORDER_INVOICES_NEED_REVIEW_AUDIT_ACTION,
      entityType: "order",
      entityId: order.id,
      meta: { path: ["kind"], equals: LINE_LEFT_OFF_KIND },
    },
    orderBy: { createdAt: "desc" },
    select: { userId: true, createdAt: true, meta: true },
  });
  const meta = row?.meta as { context?: unknown; kind?: unknown } | null | undefined;
  if (!row || meta?.context !== STOP_COMPLETION_CONTEXT || meta?.kind !== LINE_LEFT_OFF_KIND) {
    return false;
  }
  const delivered = await db.orderItem.findMany({
    where: { orderId: order.id, status: { not: "CANCELLED" }, deliveredQty: { gt: 0 } },
    select: { id: true },
  });
  if (delivered.length === 0) return false;
  const billed = await db.invoiceItem.findMany({
    where: {
      orderItemId: { in: delivered.map((l) => l.id) },
      invoice: { status: { not: "VOID" } },
    },
    select: { orderItemId: true },
  });
  const onAnInvoice = new Set(billed.map((b) => b.orderItemId));
  return delivered.some((l) => !onAnInvoice.has(l.id));
}

/**
 * W-2757: a delivery left the drafts as they were and a DRAFT still bills more of a line than was delivered. Only a row
 * of that kind counts; the line reads run only when one exists, and the flag clears once the draft is put right. A
 * refused order says "Refused at delivery" already, and "Deliver again" is its way on.
 */
async function draftNotRestated(
  db: AuditUserReader,
  order: { id: string; tenantId?: string | null; status?: string | null },
): Promise<boolean> {
  // Only while something is delivered: after Undo the draft bills the order again, and that is right.
  if (!order.tenantId || !DELIVERED_STATUSES.includes(order.status as OrderStatus)) return false;
  const row = await db.auditLog.findFirst({
    where: {
      tenantId: order.tenantId,
      action: ORDER_INVOICES_NEED_REVIEW_AUDIT_ACTION,
      entityType: "order",
      entityId: order.id,
      meta: { path: ["kind"], equals: DRAFT_NOT_RESTATED_KIND },
    },
    orderBy: { createdAt: "desc" },
    select: { userId: true, createdAt: true, meta: true },
  });
  if ((row?.meta as { kind?: unknown } | null | undefined)?.kind !== DRAFT_NOT_RESTATED_KIND)
    return false;
  const lines = await db.orderItem.findMany({
    where: { orderId: order.id, status: { not: "CANCELLED" } },
    select: { id: true, deliveredQty: true },
  });
  const drafted = await db.invoiceItem.findMany({
    where: { orderItemId: { in: lines.map((l) => l.id) }, invoice: { status: "DRAFT" } },
    select: { orderItemId: true, qty: true },
  });
  return lines.some((l) => {
    const billed = drafted.reduce((n, d) => (d.orderItemId === l.id ? n + Number(d.qty) : n), 0);
    return billed - Number(l.deliveredQty ?? 0) > 0.001;
  });
}

/**
 * B1659 PR-D (D-6, class sweep S-29): the shared out-of-step predicate, read live with NO stop audit-row gate. Returns the
 * kind of flag to show, or null when the order is in step. Advisory: a failed read says nothing.
 */
type FlagKind = NonNullable<OrderInvoicesNeedReview["kind"]>;
const REASON_OF_KIND: Record<FlagKind, string> = {
  LINE_SHORT: ORDER_LINE_LEFT_OFF_MESSAGE,
  REVIEW: ORDER_INVOICES_NEED_REVIEW_MESSAGE,
};

async function outOfStepKind(
  db: unknown,
  order: { id: string; tenantId?: string | null },
): Promise<FlagKind | null> {
  if (!order.tenantId) return null;
  try {
    const { found } = await findOutOfStepOrders(db as OutOfStepReader, order.tenantId, {
      orderId: order.id,
    });
    const hit = found[0];
    if (!hit) return null;
    const high = hit.reasons.filter((r) => MISMATCH_SEVERITY[r] === "high");
    return high.every((r) => r === "DELIVERED_UNBILLED") ? "LINE_SHORT" : "REVIEW";
  } catch (err) {
    logger.warn(
      `out-of-step read for order ${order.id} skipped: ${(err as Error)?.message ?? err}`,
    );
    return null;
  }
}

/**
 * Stamp `order.invoicesNeedReview` for a staff reader; do nothing (and run no query) for anyone else.
 * `db` is the tenant-scoped client (`prisma.forTenant()`).
 */
export async function attachInvoicesNeedReview(
  db: AuditUserReader,
  order: { id: string; tenantId?: string | null; status?: string | null },
  user: Pick<JwtPayload, "role" | "type">,
): Promise<void> {
  if (!seesInvoicesNeedReview(user)) return;
  try {
    if (!(await invoicesNeedReview(db, order.id))) {
      const leftOff = await lineLeftOff(db, order);
      const overBilled = !leftOff && (await draftNotRestated(db, order));
      const kind: FlagKind | null = leftOff
        ? "LINE_SHORT"
        : overBilled
          ? "REVIEW"
          : await outOfStepKind(db, order);
      (order as { invoicesNeedReview?: OrderInvoicesNeedReview }).invoicesNeedReview = kind
        ? {
            flagged: true,
            reason: overBilled ? DRAFT_NOT_RESTATED_MESSAGE : REASON_OF_KIND[kind],
            kind,
          }
        : { flagged: false };
      return;
    }
    const out: OrderInvoicesNeedReview = {
      flagged: true,
      reason: REASON_OF_KIND.REVIEW,
      kind: "REVIEW",
    };
    const stop = await flaggedAtStop(db, order);
    if (stop) out.flaggedAtStop = stop;
    (order as { invoicesNeedReview?: OrderInvoicesNeedReview }).invoicesNeedReview = out;
  } catch (err) {
    logger.warn(
      `invoicesNeedReview for order ${order.id} skipped: ${(err as Error)?.message ?? err}`,
    );
  }
}

/**
 * W-2667 (staff only): marks the drafts a hand-over leaves behind, from the pickup's own read, and says what it will ask
 * for. The amount is planned only for two or more open drafts, or a line not fully billed beside a live invoice.
 */
export async function attachHeldDrafts(
  db: unknown,
  order: {
    id: string;
    status: string;
    lineItems?: Array<{ status?: string; qty: unknown; invoicedQty?: unknown }>;
    invoices?: Array<{ id: string; status: string } & OrderInvoiceHeldField>;
  } & OrderPickupDueField,
  user: Pick<JwtPayload, "role" | "type">,
  service: Pick<InvoicesService, "pickupDue">,
): Promise<void> {
  const invoices = (order.invoices ?? []).filter((i) => i.status !== "VOID"); // scan-ok: draft-payment-not-void (invoices, not payments)
  if (!seesInvoicesNeedReview(user) || !invoices.length) return;
  const drafts = invoices.filter((i) => i.status === "DRAFT").length;
  const unbilled = order.lineItems?.some(
    (l) => l.status !== "CANCELLED" && Number(l.qty) - Number(l.invoicedQty ?? 0) > QTY_EPSILON,
  );
  const plan = COMPLETABLE.has(order.status) && (drafts > 1 || unbilled);
  if (!plan && !(drafts && invoices.length > 1)) return;
  try {
    const left = await leftDrafts(db, order.id);
    for (const inv of invoices) if (left.held.includes(inv.id)) inv.held = true;
    if (plan) order.pickupDue = await service.pickupDue(order.id, left);
  } catch (err) {
    logger.warn(`held drafts for order ${order.id} skipped: ${(err as Error)?.message ?? err}`);
  }
}
