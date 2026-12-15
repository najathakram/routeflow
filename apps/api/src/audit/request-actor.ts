import {
  currentImpersonatedBy,
  currentRequestRole,
  currentRequestUserId,
} from "../tenant/impersonation-context";
import type { AuditEvent } from "./audit-event";

export type AuditActor = AuditEvent["actor"];

/**
 * W-1504 PR-5b: the actor of an audit row written by a writer that is not handed one (the staff writers in
 * `users.service.ts`, `SystemConfig.set`, the financial-data wipe). `TenantInterceptor` puts the signed-in user and the
 * impersonating platform admin in the request context (`tenant/impersonation-context.ts`, SA-970 §2.3), so no service
 * signature grows an argument.
 *
 * In a request with a user: that user, `via: "STAFF"` (every route that reaches these writers is a staff route: the
 * account and settings routes are TENANT_ADMIN or FINANCE). Outside a request (a cron, a script, a queue job): no user,
 * `via: "SYSTEM"`, never a guessed person.
 */
export function requestAuditActor(): AuditActor {
  const sub = currentRequestUserId();
  const ids = auditIdentity(sub, currentRequestRole(), currentImpersonatedBy());
  return { ...ids, via: sub ? "STAFF" : "SYSTEM" };
}

/**
 * The actor of a row written for a signed-in principal handed to the writer (W-1503 H-2 `paymentAuditActor`, now shared
 * by the invoice rows, W-1504 PR-2): that user, and the support admin when impersonating. No user: `via: "SYSTEM"`.
 */
export function auditActorOf(
  user:
    | { sub?: string | null; role?: string | null; impersonatedBy?: string | null }
    | null
    | undefined,
  via?: AuditActor["via"],
): AuditActor {
  const sub = user?.sub ?? null;
  const ids = auditIdentity(
    sub,
    user?.role ?? null,
    user?.impersonatedBy ?? currentImpersonatedBy(),
  );
  return { ...ids, via: sub ? (via ?? viaOfRole(user?.role)) : "SYSTEM" };
}

/** W-2050: a driver's or a buyer's own edit is not STAFF. Any other role stays STAFF. */
function viaOfRole(role: string | null | undefined): AuditActor["via"] {
  return role === "DRIVER" ? "DRIVER" : role === "CUSTOMER" ? "BUYER_ONLINE" : "STAFF";
}

/**
 * R-597 (SA-Q9): who a row names. A platform admin acting directly (a SUPER_ADMIN token, not impersonating) is not
 * tenant staff: the row has no tenant user and names the admin as `impersonatedBy`, so it reads as support in the
 * tenant's trail. Every other token keeps its own ids. Shared by the audit writers and `AuditInterceptor`.
 */
export function auditIdentity(
  sub: string | null,
  role: string | null,
  impersonatedBy: string | null,
): { userId: string | null; impersonatedBy: string | null } {
  return role === "SUPER_ADMIN" && sub && !impersonatedBy
    ? { userId: null, impersonatedBy: sub }
    : { userId: sub, impersonatedBy };
}
