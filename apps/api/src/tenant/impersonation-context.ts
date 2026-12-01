import { AsyncLocalStorage } from "async_hooks";

/**
 * Row 556 / SA-970 §2.3 - who is impersonating, for the whole request.
 *
 * `TenantInterceptor` runs the rest of the request inside `runWithImpersonation(user.impersonatedBy, ...)` (the
 * platform-admin id an impersonation token carries; `AuditLog.impersonatedBy` is written from the same field).
 * The add-on writer reads it with `currentImpersonatedBy()` so an `addon.state_changed` made under support
 * impersonation says so, without threading a new argument through every service signature.
 *
 * W-1504 PR-5b: the same store carries the signed-in user's id (`JwtPayload.sub`), so an audit row written deep in a
 * service (`SystemConfig.set`, the staff writers) names who made the change (`audit/request-actor.ts`), and the token's
 * role, so a platform admin acting directly is recorded as support (R-597, SA-Q9).
 */
const storage = new AsyncLocalStorage<{
  impersonatedBy: string | null;
  userId: string | null;
  role: string | null;
}>();

export function runWithImpersonation<T>(
  impersonatedBy: string | null | undefined,
  fn: () => T,
  userId?: string | null,
  role?: string | null,
): T {
  return storage.run(
    { impersonatedBy: impersonatedBy ?? null, userId: userId ?? null, role: role ?? null },
    fn,
  );
}

/** The platform admin impersonating this request, or null (no request context, or not impersonated). */
export function currentImpersonatedBy(): string | null {
  return storage.getStore()?.impersonatedBy ?? null;
}

/** The signed-in user of this request (`JwtPayload.sub`), or null (no request context, or no user). */
export function currentRequestUserId(): string | null {
  return storage.getStore()?.userId ?? null;
}

/** The signed-in token's role (`JwtPayload.role`), or null (no request context, or no user). */
export function currentRequestRole(): string | null {
  return storage.getStore()?.role ?? null;
}
