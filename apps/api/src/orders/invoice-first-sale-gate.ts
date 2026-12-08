import { ForbiddenException, Logger } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import type { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { permissionDeniedException } from "../auth/permissions/permission-errors";
import { isInvoiceLed, type InvoiceLedConfig } from "../invoices/invoice-led";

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
 *  - an OPERATOR with neither is refused; admins hold every group and are never asked.
 * The mode rule is the permission guard's own (roles.guard.ts checkGroups): `shadow` logs the would-deny and allows, a failed
 * lookup never blocks in shadow, anything else refuses. A bare build with no permissions service skips it (packingSlips).
 */
export async function assertInvoiceFirstSaleDoor(
  deps: {
    permissions?: Pick<OperatorPermissionsService, "mode" | "hasAny">;
    featureConfig?: InvoiceLedConfig;
  },
  user: JwtPayload,
): Promise<void> {
  const { permissions } = deps;
  if (!permissions || user.role !== UserRole.OPERATOR) return;
  let mode: ReturnType<typeof permissions.mode> | undefined;
  let led = false;
  let allowed: boolean;
  try {
    mode = permissions.mode();
    if (await permissions.hasAny(user, ["ORDERS"])) return;
    led = await isInvoiceLed(deps.featureConfig, user.tenantId);
    allowed = led && (await permissions.hasAny(user, ["FINANCE"]));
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
