import { UserRole, UserStatus } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";

/**
 * IF-1S.R PR 3 (decision 2026-12-07, rule 3): the principal of a run nobody clicked, today the recurring cron's sale. A tenant-owned
 * template sells as STAFF (TENANT_ADMIN), and `sub` is truly null: no sentinel string (it fails the User foreign key at the
 * promote and writes a fake name everywhere), no synthetic User row. It carries no restriction acknowledgement and no
 * `deniedGroups`, so a sale built for it must pass `priceEditAllowed` itself. ONE importer, `recurring-invoices/recurring-sale.ts`
 * (`unattended-principal.census.spec.ts`): acting as nobody must not spread.
 */
export function unattendedPrincipal(tenantId: string): JwtPayload {
  return {
    // the ONE cast: JwtPayload.sub is a required string, and every reader of it on the sale path takes a null (StockMovement
    // .performedById, OrderReviewFlag.resolvedById, OrderItem.overriddenBy are all nullable)
    sub: null as unknown as string,
    username: "recurring-invoices",
    role: UserRole.TENANT_ADMIN,
    status: UserStatus.ACTIVE,
    forcePasswordChange: false,
    tenantId,
    tenantSlug: null,
  };
}
