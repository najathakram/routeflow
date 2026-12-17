import type { UserRole, UserStatus } from "@prisma/client";
import type { JwtPayload } from "./jwt-payload.interface";

/** The user fields a staff token carries; OAuth rows may hold null where password login has booleans. */
export interface StaffClaimsUser {
  id: string;
  username: string;
  role: UserRole;
  status: UserStatus;
  forcePasswordChange?: boolean | null;
  tenantId?: string | null;
  isAdmin?: boolean | null;
  canActAsDriver?: boolean | null;
}

/** The ONE place staff JWT claims are built (login, refresh, force-refresh, Google, Apple). */
export function buildStaffClaims(
  user: StaffClaimsUser,
  tenantSlug: string | null | undefined,
  hasPassword: boolean,
): JwtPayload {
  return {
    sub: user.id,
    username: user.username,
    role: user.role,
    status: user.status,
    forcePasswordChange: user.forcePasswordChange ?? false,
    tenantId: user.tenantId ?? null,
    tenantSlug: tenantSlug ?? null,
    isAdmin: !!user.isAdmin || user.role === "TENANT_ADMIN",
    canActAsDriver: user.canActAsDriver ?? false,
    hasPassword,
  };
}
