import { ForbiddenException, Logger } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import type { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { permissionDeniedException } from "../auth/permissions/permission-errors";
import { isInvoiceLed, type InvoiceLedConfig } from "../invoices/invoice-led";
import type { PrismaService } from "../prisma/prisma.service";
import type { CreateSaleDto } from "./dto/create-sale.dto";
import { beganAsInvoiceFirstDraft } from "./invoice-first-origin";
import type { SaleOptions } from "./sale-options";

const logger = new Logger("InvoiceFirstSaleGate");

/** R-2409: this door's 403 names both ways in (same PERMISSION_DENIED code and `groups`; only the words differ). */
export const SALE_DOOR_DENIED_MESSAGE =
  "Selling here needs Orders access, or Billing access while invoices come first. Ask your account admin.";

/**
 * IF-1S.7 7b: the permission door of the invoice-first sale (`POST /orders/sell`, `POST /orders/sell/finalize`). Both routes
 * are open to ORDERS or FINANCE at the guard (any-of); this is the rest of the rule, ONE place:
 *  - an OPERATOR who holds ORDERS is unchanged (no switch read);
 *  - an OPERATOR who holds FINANCE but not ORDERS (billing) may sell only while the business is invoice-led
 *    (`isInvoiceLed`, the one read of the switch; never the web's start mode), else 403 PERMISSION_DENIED;
 *    a finalize (`finishingKey`) also passes with the switch off when the draft under that key is marked and theirs (W-1805);
 *  - an OPERATOR with a ready-made access passes (W-3531: AccessInterceptor already let the route through);
 *  - an OPERATOR with neither is refused; admins hold every group and are never asked.
 * The mode rule is the permission guard's own (roles.guard.ts checkGroups): `shadow` logs the would-deny and allows, a failed
 * lookup never blocks in shadow, anything else refuses. A bare build with no permissions service skips it (packingSlips).
 */
export async function assertInvoiceFirstSaleDoor(
  deps: {
    permissions?: Pick<OperatorPermissionsService, "mode" | "hasAny" | "effective">;
    featureConfig?: InvoiceLedConfig;
    prisma?: Pick<PrismaService, "forTenant">;
  },
  user: JwtPayload,
  finishingKey?: string,
): Promise<void> {
  const { permissions } = deps;
  if (!permissions || user.role !== UserRole.OPERATOR) return;
  let mode: ReturnType<typeof permissions.mode> | undefined;
  let led = false;
  let allowed: boolean;
  try {
    mode = permissions.mode();
    if (await permissions.hasAny(user, ["ORDERS"])) return;
    if ((await permissions.effective(user)).access) return; // W-3531: the access opens this door itself
    led = await isInvoiceLed(deps.featureConfig, user.tenantId);
    allowed =
      (led || (await savedOwnDraft(deps.prisma, user, finishingKey))) &&
      (await permissions.hasAny(user, ["FINANCE"]));
  } catch (err) {
    if (mode === "shadow") {
      logger.error(
        `invoice-first door lookup failed (shadow, allowed) tenant=${user.tenantId ?? "-"}`,
      );
      return;
    }
    throw err;
  }
  if (allowed) return;
  if (mode === "shadow") {
    logger.warn(`would-deny invoice-first sale door tenant=${user.tenantId ?? "-"} led=${led}`);
    return;
  }
  const denied = permissionDeniedException(led ? ["ORDERS", "FINANCE"] : ["ORDERS"]);
  throw new ForbiddenException({
    ...(denied.getResponse() as object),
    message: SALE_DOOR_DENIED_MESSAGE,
  });
}

/**
 * `createSale`'s options for a plain sale of an invoice-led business (this server's own read); no other passes any.
 * W-2627: the note is typed for the invoice. W-2860: a deliver-later one is marked, so its invoice can finish or discard
 * it; without a key it could never be found again, so it isn't.
 */
export async function plainSaleOptions(
  featureConfig: InvoiceLedConfig | undefined,
  user: JwtPayload,
  sale: Pick<CreateSaleDto, "notes" | "deliveredNow" | "deliveredOn" | "idempotencyKey">,
): Promise<Array<Pick<SaleOptions, "invoiceNotes" | "markDeliverLater">>> {
  if (!(await isInvoiceLed(featureConfig, user.tenantId))) return [];
  const later = sale.deliveredNow === false || sale.deliveredOn != null; // createSale settles which day it is
  return [
    {
      invoiceNotes: sale.notes ?? null,
      ...(later && sale.idempotencyKey ? { markDeliverLater: true as const } : {}),
    },
  ];
}

/** Did this user save an invoice-first draft under `key`? Tenant-scoped; no key (the sell door) is false. */
async function savedOwnDraft(
  prisma: Pick<PrismaService, "forTenant"> | undefined,
  user: JwtPayload,
  key: string | undefined,
): Promise<boolean> {
  if (!prisma || !key) return false;
  const db = prisma.forTenant();
  const order = await db.order.findFirst({ where: { idempotencyKey: key }, select: { id: true } });
  return !!order && beganAsInvoiceFirstDraft(db, order, user.sub);
}
