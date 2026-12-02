import { ForbiddenException } from "@nestjs/common";
import { FORBIDDEN_MESSAGE } from "@nestjs/core/guards/constants";
import type { UserRole } from "@prisma/client";
import { ROLES_KEY } from "../auth/decorators/roles.decorator";
import { ROLE_SATISFIES } from "../auth/guards/roles.guard";
import { NO_IMPERSONATION_KEY, supportSessionRefusal } from "../auth/guards/no-impersonation.guard";

/**
 * AUTOPAY-1 W2: a route's own admission, checked at run time from THAT route's decorators (`@Roles`,
 * `@NoImpersonation`), for a caller whose own guards are wider. The quote's CHECKOUT answer and `checkoutGate` pass
 * `createCheckout`: its decorators are the one declaration, so the three cannot drift (the access map, which reads
 * `@Roles(UserRole.X)` literally, keeps seeing them on the route).
 *
 * Throws the refusal the route guards give, in their order: RolesGuard first (a guard returning false is Nest's
 * `ForbiddenException(FORBIDDEN_MESSAGE)`), then NoImpersonationGuard. A route with no `@Roles` admits nobody (RolesGuard
 * returns false for it too). Pure: no read, no write.
 */
export function assertRouteAdmission(
  user: { role?: string | null; impersonatedBy?: string | null },
  route: object,
): void {
  const required = (Reflect.getMetadata(ROLES_KEY, route) as UserRole[] | undefined) ?? [];
  const satisfied = user.role ? (ROLE_SATISFIES[user.role as UserRole] ?? []) : [];
  if (!required.some((r) => satisfied.includes(r))) {
    throw new ForbiddenException(FORBIDDEN_MESSAGE);
  }
  const scope = Reflect.getMetadata(NO_IMPERSONATION_KEY, route) as string | undefined;
  if (scope && user.impersonatedBy != null) throw supportSessionRefusal();
}
