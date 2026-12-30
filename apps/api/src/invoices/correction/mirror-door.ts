import { accessMayEdit, accessMayEditSale } from "../issued-edit-permission";
import { ConflictException, ForbiddenException } from "@nestjs/common"; // discount-source: exempt (reads no money; the draft is restated by reconcileOrderDraftInvoice)
import { InvoiceStatus, OrderStatus, RouteRunStatus, UserRole } from "@prisma/client";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { operatorDeniedGroups } from "../../auth/permissions/operator-denied-groups";
import { isAdminInTenant } from "../../common/admin-in-tenant";
import type { AfterCommit } from "../../common/after-commit";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { ORDER_CHANGED_DURING_EDIT_MESSAGE } from "../../orders/delivered-line-copy";
import { holdsLiveDeliveredLine } from "../../orders/delivered-line-lock";
import { assertRevisionCurrent } from "../../orders/locked-edit-guards";
import { issueSaleOffered, type IssuableInvoice } from "../../orders/invoice-issue-offer";
import { shouldSkipInPlaceResync } from "../../orders/merge-idempotency";
import { billsAtShipment } from "../../orders/order-status-invoicing";
import type { PrismaService } from "../../prisma/prisma.service";
import { assertSalesNotLockedForEdit } from "../../regulated/filing-lock";
import type { UpdateInvoiceDto } from "../dto/update-invoice.dto";
import {
  INVOICE_EDIT_BEFORE_DELIVERY_KEY,
  readInvoiceLedStrict,
  readModeStrict,
  type InvoiceLedConfig,
} from "../invoice-led";
import { RECONCILE_PARTIALS } from "../invoice-partition";
import type { InvoicesService } from "../invoices.service";
import { assertInvoiceCurrent } from "../locked-invoice-edit";
import { loadResyncInputs } from "../resync-plan";
import { readOnlySplitDeps, splitDraftPairs } from "../split-draft-reconcile";
import { liveInvoicesOfSale } from "./sale-invoice-links";
import { isEditableSaleGroup } from "./sibling-group";
import type { SaleRevision, SaleRevisionInput } from "./sale-revision";

/**
 * W-2592 (decision 2026-12-21, rule 3): the DRAFT invoice that mirrors an undelivered order takes a line edit as one order
 * edit, through the sale translator. This file says when that door is open, for whom, and restates the draft inside the
 * order edit's transaction. It opens no transaction and takes no lock: the engine and the reconcile hold them.
 */
type DoorPrisma = Pick<PrismaService, "forTenant" | "getTenantId">;

const isOpenStatus = (status: unknown) =>
  status === OrderStatus.PENDING || status === OrderStatus.CONFIRMED;

/** The order while its goods are all still here: PENDING or CONFIRMED, on no run or a SCHEDULED one, nothing shipped or delivered. */
async function undeliveredOrder(db: any, orderId: string) {
  const order = await db.order.findUnique({
    where: { id: orderId }, // discount-source: exempt (a status gate; no mode read)
    select: {
      status: true,
      shippedAt: true,
      fulfillPath: true,
      routeRun: { select: { status: true } },
      lineItems: { select: { status: true, deliveredQty: true } },
    },
  });
  const open =
    !!order &&
    isOpenStatus(order.status) &&
    !order.shippedAt &&
    (!order.routeRun || order.routeRun.status === RouteRunStatus.SCHEDULED) &&
    !holdsLiveDeliveredLine(order.lineItems);
  return open ? order : null;
}

/** Office staff who may change both orders and invoices, read live. */
async function assertMayEditBoth(
  prisma: DoorPrisma,
  actor: JwtPayload | undefined,
  tenantId: string,
): Promise<void> {
  if (isAdminInTenant(actor, tenantId)) return;
  if (actor?.role === UserRole.OPERATOR) {
    if (await accessMayEdit(prisma, actor, tenantId)) return; // W-3599
    const { sub, role } = actor;
    const denied = await operatorDeniedGroups(prisma as PrismaService, { sub, role, tenantId });
    if (!denied.includes("ORDERS") && !denied.includes("FINANCE")) return;
  }
  throw new ForbiddenException({
    code: API_ERROR_CODES.INVOICE_LINES_NOT_ALLOWED,
    message: "Only staff who can change both orders and invoices can change these lines.",
  });
}

/** The sale's invoices bill every line of the order in full, each row linked: a restatement can stand in for them. */
export async function billsWholeOrder(db: any, orderId: string): Promise<boolean> {
  const plan = await loadResyncInputs(db, orderId);
  return !!plan && !shouldSkipInPlaceResync(plan.order.lineItems);
}

/**
 * May this person change this invoice's lines before delivery? Asked by the save, the preview and the offer below.
 * `false` is today's answer (the 400 that points to the order). A caller the door is not for is refused with 403.
 * W-2672: a saved draft (order DRAFT) opens by the switch alone, for whoever may issue it; anyone else gets today's 400.
 * W-3734: an undelivered order's draft opens by its switch, or for a person whose access may edit any invoice.
 */
export async function mirrorDoorOpen(
  deps: { prisma: DoorPrisma; featureConfig: InvoiceLedConfig },
  tenantId: string | null | undefined,
  inv: Record<string, any>,
  actor: JwtPayload | undefined,
): Promise<boolean> {
  if (!tenantId || !inv.orderId || inv.deliveryBatchId) return false;
  if (inv.status !== InvoiceStatus.DRAFT) return false;
  const db: any = deps.prisma.forTenant();
  const at = await db.order.findUnique({ where: { id: inv.orderId }, select: { status: true } }); // discount-source: exempt (status only)
  const savedDraft = at?.status === OrderStatus.DRAFT;
  if (savedDraft) {
    if (!(await readInvoiceLedStrict(db, tenantId))) return false;
    if (!(await issueSaleOffered(deps, actor, inv as IssuableInvoice))) return false;
  } else {
    if (
      !(await readModeStrict(db, tenantId, INVOICE_EDIT_BEFORE_DELIVERY_KEY)) &&
      !(await accessMayEditSale(deps.prisma, actor, tenantId, inv.orderId))
    )
      return false;
    const order = await undeliveredOrder(db, inv.orderId);
    if (!order || (await billsAtShipment(deps.featureConfig, tenantId, order, true))) return false;
  }
  const live = await liveInvoicesOfSale(db, inv.orderId);
  if (!isEditableSaleGroup(live) || live.some((i) => i.status !== InvoiceStatus.DRAFT))
    return false;
  if (!(await billsWholeOrder(db, inv.orderId))) return false;
  // a split whose lines no longer fall on its drafts (a category's invoice setting changed since) can't be restated
  if (live.length > 1 && !(await splitDraftPairs(readOnlySplitDeps, inv.orderId, db))) return false;
  if (!savedDraft) await assertMayEditBoth(deps.prisma, actor, tenantId);
  return true;
}

/**
 * After the edit every draft must still bill a line. The door saw the lines fit the drafts and an edit changes only the
 * lines of its own invoice, so fewer groups than drafts means that one is left empty. Voiding it alone would leave its
 * goods on the order, to be billed again: hence the words.
 */
async function assertDraftKeepsALine(tx: any, orderId: string, invoiceId: string): Promise<void> {
  const drafts = await tx.invoice.count({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
  });
  const billing: any[] = await tx.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" }, qty: { gt: 0 } },
  });
  const lines = billing.map((li) => ({ li, remainingQty: 1 }));
  const groups = lines.length ? await readOnlySplitDeps.groupOrderLinesForInvoicing(lines, tx) : [];
  if (groups.length >= drafts) return;
  const had = await tx.invoiceItem.count({ where: { invoiceId, orderItemId: { not: null } } });
  const [only, them] =
    had > 1 ? ["These are the only products", "them"] : ["This is the only product", "it"];
  throw new ConflictException({
    code: API_ERROR_CODES.ORDER_EDIT_EMPTIES_INVOICE,
    message: `${only} on this invoice. Void this invoice, then take ${them} off on the order.`,
  });
}

/**
 * What the detail read tells the page: the door's own test, and the filed-period lock. A refused
 * person or an unreadable setting is no offer, and the page still opens.
 */
export async function linesOffered(...ask: Parameters<typeof mirrorDoorOpen>): Promise<boolean> {
  const [{ prisma }, tenantId, inv] = ask;
  try {
    if (!(await mirrorDoorOpen(...ask))) return false;
    const db = prisma.forTenant() as any;
    await assertSalesNotLockedForEdit(db, { tenantId: tenantId!, invoiceId: inv.id });
    return true;
  } catch {
    return false;
  }
}

/** Both copies the page holds must be the current ones; a missing one is a stale one. The engine asks again under its locks. */
export async function assertMirrorTokens(
  prisma: DoorPrisma,
  inv: Record<string, any>,
  dto: UpdateInvoiceDto,
): Promise<void> {
  const reload = (code: string) =>
    new ConflictException({ code, message: "Reload this invoice, then save again." });
  if (!dto.expectedUpdatedAt) throw reload(API_ERROR_CODES.INVOICE_STALE);
  assertInvoiceCurrent(inv, dto.expectedUpdatedAt);
  if (dto.expectedOrderRevisionNumber == null) throw reload(API_ERROR_CODES.ORDER_REVISION_STALE);
  await assertRevisionCurrent(
    prisma.forTenant() as any,
    inv.orderId,
    dto.expectedOrderRevisionNumber,
  );
}

/**
 * The draft restated by its own writer in the order edit's transaction, after the engine took the Order and invoice locks.
 * `lockedStatus` is the order's status as read under that lock (the edit may since have put it back to PENDING). The door
 * saw the lines fit the sale's drafts, so if they no longer do, the edit added a product that none of the drafts can bill.
 */
export async function restateMirrorInTx(p: {
  tx: any;
  after: AfterCommit;
  invoices: Pick<InvoicesService, "reconcileOrderDraftInvoice">;
  orderId: string;
  lockedStatus: string;
  input: SaleRevisionInput;
  sale: SaleRevision;
  actor: string | null;
}): Promise<any[]> {
  const { tx, orderId, input } = p;
  const open =
    p.lockedStatus === OrderStatus.DRAFT ||
    (isOpenStatus(p.lockedStatus) && !!(await undeliveredOrder(tx, orderId)));
  if (!open)
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT,
      message: ORDER_CHANGED_DURING_EDIT_MESSAGE,
    });
  await p.sale.assertCurrent(tx);
  await assertDraftKeepsALine(tx, orderId, input.invoiceId);
  const rows = await p.invoices.reconcileOrderDraftInvoice(orderId, {
    basis: "order",
    tx,
    after: p.after,
    actor: p.actor,
  });
  if (rows === null || rows === RECONCILE_PARTIALS)
    throw new ConflictException({
      code: API_ERROR_CODES.INVOICE_LINE_NEEDS_OWN_INVOICE,
      message:
        "A product you added needs a separate invoice. Take it off here, then add it on a new invoice.",
    });
  const header = p.sale.headerOf(input.invoiceId);
  if (header) await tx.invoice.update({ where: { id: input.invoiceId }, data: header });
  return [rows].flat();
}

/** The dry run's own fact: this save puts a CONFIRMED order back to PENDING. */
export async function backToPending(db: any, orderId: string, lockedStatus: string) {
  if (lockedStatus !== OrderStatus.CONFIRMED) return {};
  const now = await db.order.findUnique({ where: { id: orderId }, select: { status: true } }); // discount-source: exempt (status only)
  return now?.status === OrderStatus.PENDING ? { orderBackToPending: true } : {};
}
