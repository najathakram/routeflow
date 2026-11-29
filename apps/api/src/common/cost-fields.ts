import { UserRole } from "@prisma/client";

/**
 * W-1498 / SA-1548 s8: who may see a product's cost-derived figures (cost of sale, margin).
 *
 * SA-1548 T6a adds `COST_FIELDS` and `redactCostFields` to THIS file; keep the viewer predicate
 * here so there is one place that answers "may this caller see cost".
 */
export interface CostViewerPrincipal {
  role: UserRole | null | undefined;
  /** The operator's denied permission groups (`operatorDeniedGroups`); undefined = not read. */
  deniedGroups: readonly string[] | undefined;
}

/**
 * TENANT_ADMIN and SUPER_ADMIN see cost; an OPERATOR only while holding PRICING ("Pricing, costs &
 * margins"). An OPERATOR whose denied groups were not read (undefined) is refused: fail closed.
 * Everyone else: false.
 */
export function maySeeCost(p: CostViewerPrincipal): boolean {
  if (p.role === UserRole.TENANT_ADMIN || p.role === UserRole.SUPER_ADMIN) return true;
  if (p.role === UserRole.OPERATOR) {
    return p.deniedGroups !== undefined && !p.deniedGroups.includes("PRICING");
  }
  return false;
}
