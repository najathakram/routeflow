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
import { billsAtShipment } from "../../orders/order-status-invoicing";
import type { PrismaService } from "../../prisma/prisma.service";
import type { UpdateInvoiceDto } from "../dto/update-invoice.dto";
import type { InvoiceLedConfig } from "../invoice-led";
import { RECONCILE_PARTIALS } from "../invoice-partition";
import type { InvoicesService } from "../invoices.service";
import { assertInvoiceCurrent } from "../locked-invoice-edit";
import { liveInvoicesOfSale } from "./sale-invoice-links";
import { isEditableSaleGroup } from "./sibling-group";
import type { SaleRevision, SaleRevisionInput } from "./sale-revision";

/**
 * W-2592 (decision 2026-12-21, rule 3): the DRAFT invoice that mirrors an undelivered order takes a line edit as one order
 * edit, through the sale translator. This file says when that door is open, for whom, and restates the draft inside the
 * order edit's transaction. It opens no transaction and takes no lock: the engine and the reconcile hold them.
 */
export const INVOICE_EDIT_BEFORE_DELIVERY_KEY = "invoice_edit_before_delivery";

type DoorPrisma = Pick<PrismaService, "forTenant">;

/** The stored mode, never the cached one: no row is off, and a failed read or an unknown value throws, never a guess. */
async function modeOn(db: any, tenantId: string): Promise<boolean> {
  const row = await db.tenantFeatureConfig.findUnique({
    where: { tenantId_featureKey: { tenantId, featureKey: INVOICE_EDIT_BEFORE_DELIVERY_KEY } },
    select: { mode: true },
  });
  if (!row || row.mode === "off") return false;
  if (row.mode === "on") return true;
  throw new Error(`Unknown ${INVOICE_EDIT_BEFORE_DELIVERY_KEY} mode "${row.mode}"`);
}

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
    const denied = await operatorDeniedGroups(prisma as PrismaService, {
      sub: actor.sub,
      role: actor.role,
      tenantId,
    });
    if (!denied.includes("ORDERS") && !denied.includes("FINANCE")) return;
  }
  throw new ForbiddenException({
    code: API_ERROR_CODES.INVOICE_LINES_NOT_ALLOWED,
    message: "Only staff who can change both orders and invoices can change these lines.",
  });
}

/**
 * Is this save a line edit of an undelivered order's draft that the door takes? `false` is today's answer (the 400 that
 * points to the order). A caller the door is not for is refused with 403.
 */
export async function mirrorDoorOpen(
  deps: { prisma: DoorPrisma; featureConfig: InvoiceLedConfig },
  tenantId: string | null | undefined,
  inv: Record<string, any>,
  dto: UpdateInvoiceDto,
  actor: JwtPayload | undefined,
): Promise<boolean> {
  if (!tenantId || !dto.items || !inv.orderId || inv.deliveryBatchId) return false;
  if (inv.status !== InvoiceStatus.DRAFT) return false;
  const db: any = deps.prisma.forTenant();
  if (!(await modeOn(db, tenantId))) return false;
  const order = await undeliveredOrder(db, inv.orderId);
  if (!order || (await billsAtShipment(deps.featureConfig, tenantId, order))) return false;
  const live = await liveInvoicesOfSale(db, inv.orderId);
  if (!isEditableSaleGroup(live) || live.some((i) => i.status !== InvoiceStatus.DRAFT))
    return false;
  await assertMayEditBoth(deps.prisma, actor, tenantId);
  return true;
}

/** Both copies the page holds must be the current ones; a missing one is a stale one. The engine asks again under its locks. */
export async function assertMirrorTokens(
  prisma: DoorPrisma,
  inv: Record<string, any>,
  dto: UpdateInvoiceDto,
): Promise<void> {
  const reload = (code: string, what: string) =>
    new ConflictException({ code, message: `Reload this ${what}, then save again.` });
  if (!dto.expectedUpdatedAt) throw reload(API_ERROR_CODES.INVOICE_STALE, "invoice");
  assertInvoiceCurrent(inv, dto.expectedUpdatedAt);
  if (dto.expectedOrderRevisionNumber == null)
    throw reload(API_ERROR_CODES.ORDER_REVISION_STALE, "invoice");
  await assertRevisionCurrent(
    prisma.forTenant() as any,
    inv.orderId,
    dto.expectedOrderRevisionNumber,
  );
}

/**
 * The draft restated by its own writer in the order edit's transaction, after the engine took the Order and invoice locks.
 * `lockedStatus` is the order's status as read under that lock (the edit may since have put it back to PENDING). `null`:
 * the invoices can't be restated, which the caller refuses.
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
}): Promise<any[] | null> {
  const { tx, orderId, input } = p;
  if (!isOpenStatus(p.lockedStatus) || !(await undeliveredOrder(tx, orderId)))
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT,
      message: ORDER_CHANGED_DURING_EDIT_MESSAGE,
    });
  await p.sale.assertCurrent(tx);
  const rows = await p.invoices.reconcileOrderDraftInvoice(orderId, {
    basis: "order",
    tx,
    after: p.after,
    actor: p.actor,
  });
  if (rows === null || rows === RECONCILE_PARTIALS) return null;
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
