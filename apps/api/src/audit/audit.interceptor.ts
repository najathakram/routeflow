import { Injectable, NestInterceptor, ExecutionContext, CallHandler } from "@nestjs/common";
import type { Request } from "express";
import { AuditService } from "./audit.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { auditIdentity } from "./request-actor";
import { GLOBAL_PREFIX, matchedTemplateParts, rawPath } from "../common/redacted-route";

/** HTTP methods that constitute a mutation */
const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * SA-824 race ruling 4: the resolve route (POST /invoices/payments/by-key/:key/resolve) writes ONE audit row
 * of its own with the key's sha256. The generic row would be a second one AND carry the RAW key in `action`.
 */
const SELF_AUDITED_PATH = /\/invoices\/payments\/by-key\/[^/]+\/resolve\/?$/i;

/**
 * IF-2p: POSTs that write nothing, so a generic mutation row would record an edit that never happened. The invoice edit
 * preview (`POST /invoices/:id/edit-preview`) and the order edit's total (W-3683, staff and portal) are POSTs only because
 * they carry the edit body.
 */
const READ_ONLY_POST_PATH = /\/(invoices\/[^/]+\/edit-preview|orders\/[^/]+\/items\/total)\/?$/i;

/**
 * B1659 C1b (R-1600): `PATCH /orders/:id/items` carrying `invoiceUpdate.dryRun === true` is a dry run. The edit rolls
 * back and nothing is written, so a generic mutation row would record an edit that never happened. Strict boolean
 * `true` only: a missing, string or numeric `dryRun` is a real save and keeps its row. `previewReturn` (W-3747) likewise.
 */
const ORDER_ITEMS_PATH = /\/orders\/[^/]+\/items\/?$/i;
function isDryRunOrderEdit(req: Request, path: string): boolean {
  if (req.method !== "PATCH" || !ORDER_ITEMS_PATH.test(path)) return false;
  const body = req.body as
    { invoiceUpdate?: { dryRun?: unknown }; previewReturn?: unknown } | undefined;
  if (body?.previewReturn === true) return true;
  const iu = body?.invoiceUpdate;
  return typeof iu === "object" && iu !== null && iu.dryRun === true;
}

/** Stored in place of a path when the request matched no route template. */
export const AUDIT_UNMATCHED_PATH = "<unmatched>";

/** Marker stored for an id that came from a secret-bearing path parameter. */
export const AUDIT_REDACTED = "[redacted]";

/** A path parameter whose name contains "token" carries a secret, never an id. */
const TOKEN_PARAM = /^:[A-Za-z0-9_]*token/i;

/**
 * The audit target for a mutation, built from the ROUTE TEMPLATE (`req.route.path`, e.g.
 * `/buyer/invites/:token/accept`), never from the raw URL: a secret carried in a path parameter
 * never reaches storage, and neither does a query string. The template is known before the handler
 * runs, so a request that later fails is recorded exactly like one that succeeds.
 *
 * - `action`     `METHOD /template` (global prefix removed), or `METHOD <unmatched>` when no route matched
 *                (the raw path is never stored then).
 * - `entityType` the first template segment.
 * - `entityId`   the second segment's value when it is an ordinary path parameter, the template text when it
 *                is a literal, and `[redacted]` when it is a token-named parameter.
 */
export function deriveAuditTarget(req: Request): {
  action: string;
  entityType: string;
  entityId: string | null;
} {
  const templateParts = matchedTemplateParts(req);
  if (templateParts === null) {
    return {
      action: `${req.method} ${AUDIT_UNMATCHED_PATH}`,
      entityType: "unknown",
      entityId: null,
    };
  }
  const rawParts = rawPath(req).replace(GLOBAL_PREFIX, "").split("/").filter(Boolean);
  const idSegment = templateParts[1];
  let entityId: string | null = null;
  if (idSegment !== undefined) {
    if (!idSegment.startsWith(":")) entityId = idSegment;
    else if (TOKEN_PARAM.test(idSegment)) entityId = AUDIT_REDACTED;
    else entityId = rawParts[1] ?? null;
  }
  return {
    action: `${req.method} /${templateParts.join("/")}`,
    entityType: templateParts[0] ?? "unknown",
    entityId,
  };
}

/**
 * Global interceptor that logs every mutation request (POST/PUT/PATCH/DELETE)
 * to the AuditLog table. Logging is fire-and-forget — it never blocks or
 * fails the main request. No rxjs imports needed (avoids monorepo dual-version
 * conflict).
 */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(private readonly auditService: AuditService) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    const req = context.switchToHttp().getRequest<Request>();

    const path = rawPath(req);
    const readOnlyPost = req.method === "POST" && READ_ONLY_POST_PATH.test(path);
    if (
      MUTATION_METHODS.has(req.method) &&
      !SELF_AUDITED_PATH.test(path) &&
      !readOnlyPost &&
      !isDryRunOrderEdit(req, path)
    ) {
      const user = (req as any).user as JwtPayload | undefined;
      // F9-006: use Express's trust-proxy-aware req.ip (trust proxy = 2 is set in
      // main.ts) — NOT the raw LEFTMOST X-Forwarded-For entry, which a client can
      // spoof by prepending a fake value (the leftmost is caller-supplied; Express
      // strips the 2 trusted proxy hops from the RIGHT to get the real client IP).
      const ip = req.ip ?? req.socket?.remoteAddress ?? null;

      const { action, entityType, entityId } = deriveAuditTarget(req);

      // Fire-and-forget: log in the next microtask so it doesn't block
      setImmediate(() => {
        this.auditService
          .log({
            tenantId: user?.tenantId ?? null,
            // B165: the interceptor runs AFTER route guards, so this is the VERIFIED
            // req.user (JwtStrategy output) — the durable trail names who really wrote.
            // R-597: on a tenant row, a platform admin acting directly reads as support (no tenant user).
            // R-636 follow-up: a row with no tenant keeps userId = sub, as before.
            ...(user?.tenantId
              ? auditIdentity(user.sub ?? null, user.role ?? null, user.impersonatedBy ?? null)
              : { userId: user?.sub ?? null, impersonatedBy: user?.impersonatedBy ?? null }),
            action,
            entityType,
            entityId,
            ip,
          })
          .catch(() => {});
      });
    }

    return next.handle();
  }
}
