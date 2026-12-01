import { currentImpersonatedBy, currentRequestUserId } from "../tenant/impersonation-context";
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
  const userId = currentRequestUserId();
  const impersonatedBy = currentImpersonatedBy();
  return userId
    ? { userId, impersonatedBy, via: "STAFF" }
    : { userId: null, impersonatedBy, via: "SYSTEM" };
}
