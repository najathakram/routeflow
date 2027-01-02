import { InvoiceStatus, OrderStatus, UserRole } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { isAdminInTenant } from "../common/admin-in-tenant";
import { PolicyService } from "../policy/policy.service";
import type { IssuedEditBy } from "../policy/policy-registry";
import type { PrismaService } from "../prisma/prisma.service";
import {
  billsWholeOrder,
  hasLineDiscount,
  liveInvoicesOfSale,
} from "./correction/sale-invoice-links";
import { isEditableSaleGroup } from "./correction/sibling-group";
import { readCorrectIssued } from "./invoice-edit-policy";

type EditActor = Pick<JwtPayload, "sub" | "role" | "access">;

/**
 * IF-2c: who may edit an issued invoice. The tenant chooses with the `invoicing.issuedEditBy` policy:
 *  - `admins` (the default, today's rule): a tenant admin only (`isAdminInTenant`);
 *  - `admins-and-finance`: a tenant admin, or an OPERATOR of this tenant who holds the Finance group.
 *
 * `mayEditIssuedInvoice` is the ONE answer, and it replaces the bare admin check inside the invoice edit decider (the
 * detail read's `editAction`, the save's mode and its gate under the lock, and the invoice-led sale translator) and in an
 * invoice-led sale's delivered-line correction (`mayCorrectIssued`, R-1158), so the Edit button and the save can never
 * disagree. `isAdminInTenant` stays the one admin predicate for the overpay allowance and the filed-month mode. Both
 * definitions are pinned to one each.
 *
 * W-3599: someone with a ready-made access edits by the admin's switch "Can change any invoice" alone (`accessMayEdit`),
 * whatever the policy says.
 *
 * Both inputs are read live on every request (the way price edits are, auth/permissions/price-edit.ts): the policy
 * through a fresh `PolicyService` (no cross-request cache) and the operator's denied groups from the user row. The rule
 * is enforced here whatever the global permissions mode is set to; the mode is not an input. A tenant admin passes with
 * no read; a driver, a customer, a super admin without a support session and a caller with no tenant are refused with
 * no read. The policy is read before the user row, so under `admins` an operator costs one read.
 *
 * Callers compute it ONCE per request, before any transaction, and pass the boolean in.
 */
export async function mayEditIssuedInvoice(
  /** The request's PrismaService (typed by the two members callers already hold). */
  prisma: { forTenant(): unknown; getTenantId(): string | null | undefined },
  actor: EditActor | null | undefined,
  requestTenantId: string | null | undefined,
): Promise<boolean> {
  if (isAdminInTenant(actor, requestTenantId)) return true;
  if (!actor || actor.role !== UserRole.OPERATOR || !requestTenantId) return false;
  if (actor.access) return accessMayEdit(prisma, actor, requestTenantId);
  const policies = new PolicyService(prisma as unknown as PrismaService);
  const raw: unknown = await policies.resolve(requestTenantId, "invoicing.issuedEditBy");
  // Fail closed: anything but the exact widening value reads as today's rule.
  const setting: IssuedEditBy = raw === "admins-and-finance" ? "admins-and-finance" : "admins";
  if (setting !== "admins-and-finance") return false;
  const denied = await operatorDeniedGroups(prisma as unknown as PrismaService, {
    sub: actor.sub,
    role: UserRole.OPERATOR,
    tenantId: requestTenantId,
  });
  return issuedEditAllowed(actor.role, requestTenantId, setting, denied);
}

/** W-3599: a ready-made access whose admin turned on "Can change any invoice"; false, with no read, for anyone else. */
export async function accessMayEdit(
  prisma: unknown,
  actor: EditActor,
  tenantId: string,
): Promise<boolean> {
  if (!actor.access) return false;
  const { sub, role } = actor;
  const permissions = new OperatorPermissionsService(prisma as PrismaService);
  return (await permissions.effective({ sub, role, tenantId })).priceEditAllowed === true;
}

/**
 * W-3734 / W-3773: may this person change this order's invoice on the invoice, on a business without the invoice-first
 * switches? The ONE rule the save, the detail read and the draft door ask. A draft with a line discount is saved on its own
 * page (W-3647); a sent invoice's discount is part of the sale's edit (W-3164). A ready-made access has no order page to
 * go to, so any other sale is theirs. Whoever else may edit an issued invoice keeps the order's way where the invoice's
 * would refuse: a sale on invoices that aren't one group, a part-delivered order, an invoice of part of its order, issued
 * corrections switched off.
 */
export async function mayEditSaleOnInvoice(
  prisma: Parameters<typeof mayEditIssuedInvoice>[0],
  actor: EditActor | null | undefined,
  tenantId: string | null | undefined,
  inv: { orderId?: string | null; status?: unknown },
): Promise<boolean> {
  if (!actor || !tenantId || !inv.orderId) return false;
  if (!(await mayEditIssuedInvoice(prisma, actor, tenantId))) return false;
  const db = prisma.forTenant() as any;
  if (inv.status === InvoiceStatus.DRAFT && (await hasLineDiscount(db, inv.orderId))) return false;
  // a draft: the door itself asks whether its order is still here and billed in full (mirror-door.ts)
  if (actor.access || inv.status === InvoiceStatus.DRAFT) return true;
  const order = await db.order.findUnique({ where: { id: inv.orderId }, select: { status: true } }); // discount-source: exempt (status only)
  return (
    order?.status !== OrderStatus.PARTIALLY_DELIVERED &&
    (await readCorrectIssued(db, tenantId)) &&
    isEditableSaleGroup(await liveInvoicesOfSale(db, inv.orderId)) &&
    (await billsWholeOrder(db, inv.orderId))
  );
}

/** The pure rule behind `mayEditIssuedInvoice`, for one role, tenant, setting and set of denied groups. */
export function issuedEditAllowed(
  role: string | null | undefined,
  requestTenantId: string | null | undefined,
  setting: IssuedEditBy,
  deniedGroups: readonly string[],
): boolean {
  if (isAdminInTenant({ role }, requestTenantId)) return true;
  return (
    role === UserRole.OPERATOR &&
    !!requestTenantId &&
    setting === "admins-and-finance" &&
    !deniedGroups.includes("FINANCE")
  );
}
