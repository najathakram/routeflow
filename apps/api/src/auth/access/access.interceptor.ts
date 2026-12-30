import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestInterceptor,
} from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { catchError, map, throwError } from "rxjs";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { isRow, shape } from "../../common/staff-only-fields";
import { PrismaService } from "../../prisma/prisma.service";
import type { JwtPayload } from "../jwt-payload.interface";
import { accessOf, hasPrices, OPEN_HANDLERS, type AccessLimit } from "./invoices-only";
import { fieldNotIncluded, plainError } from "./open-answers";
import { listedQuery, OPEN_RULES } from "./open-rules";
import { ownSavedDraft } from "./own-draft";

/**
 * W-3531: the one gate of a ready-made staff access (invoices-only.ts). It reads the operator's row on every request to a
 * handler that is not open to all or has a rule (open-rules.ts), so a change of the access works on the next request, and
 * refuses before the handler runs. An interceptor for the reason TenantRequiredInterceptor is one: it needs the verified
 * `req.user`. It awaits every read: inside an rxjs `from(...)` the handler would run outside the tenant context
 * TenantInterceptor opened. What comes back is narrowed for that person alone; everyone else's answer is not touched.
 */
@Injectable()
export class AccessInterceptor implements NestInterceptor {
  constructor(private readonly prisma: PrismaService) {}

  async intercept(context: ExecutionContext, next: CallHandler) {
    if (context.getType() !== "http") return next.handle();
    const req = context.switchToHttp().getRequest();
    const user = req?.user as JwtPayload | undefined;
    if (user?.role !== UserRole.OPERATOR) return next.handle();
    // Before the row read: sign-in is open and its user carries no `sub`.
    const key = `${context.getClass().name}.${context.getHandler().name}`;
    const open = OPEN_HANDLERS[key];
    const rule = OPEN_RULES[key];
    if (open && !open.payments && !rule) return next.handle();
    const limit = await this.limitOf(user);
    if (!limit) return next.handle();
    const { access, mayEdit } = limit;
    if (!open || (open.payments && access !== "INVOICES_AND_PAYMENTS")) throw notIncluded();
    if (!rule) return next.handle();

    user.access = access; // the print asks for it (invoices.controller.ts, getPdf)
    const { prisma } = this;
    const params = req.params ?? {};
    const draft = rule.ownDraft ? await ownSavedDraft(prisma, user, params.id) : null;
    const asked = { prisma, user, params, draft, mayEdit };
    // Express builds `query` anew on each read, so it is replaced, not changed
    if (rule.query)
      Object.defineProperty(req, "query", { value: listedQuery(req.query, rule.query) });
    if (rule.body && !(await rule.body(req.body, asked))) throw fieldNotIncluded();
    const who = { sub: user.sub, access, editable: !!draft, mayEdit };
    const { answer } = rule;
    return next.handle().pipe(
      map((out) => (answer ? shape(out, (row) => answer(row, who)) : out)),
      catchError((err) =>
        throwError(() => {
          const edits = /\.(update|editPreview)$/.test(key);
          return plainError(err, edits ? "edit" : "order", access, edits && mayEdit && !draft);
        }),
      ),
    );
  }

  /** Base client with an explicit tenant, deleted rows included: someone removed keeps the limit; no row is a refusal. */
  private async limitOf({
    sub,
    tenantId,
  }: JwtPayload): Promise<{ access: AccessLimit; mayEdit: boolean } | null> {
    if (!sub || !tenantId) throw notIncluded();
    const row = await this.prisma.user.findFirst({
      where: { id: sub, tenantId },
      select: { deniedCapabilities: true, grantedCapabilities: true },
    });
    if (!row) throw notIncluded();
    const access = accessOf(row);
    return access && { access, mayEdit: hasPrices(row) };
  }
}

const notIncluded = () =>
  new ForbiddenException({
    statusCode: 403,
    code: API_ERROR_CODES.ACCESS_NOT_INCLUDED,
    message: "This isn't part of your access. Ask your account admin.",
  });
