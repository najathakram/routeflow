import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestInterceptor,
} from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { PrismaService } from "../../prisma/prisma.service";
import type { JwtPayload } from "../jwt-payload.interface";
import { accessOf, OPEN_HANDLERS } from "./invoices-only";

/**
 * W-3531: the one gate of a ready-made staff access (invoices-only.ts). It reads the operator's row on every request to a
 * handler that is not open to all, so a change of the access works on the next request, and refuses before the handler runs.
 * An interceptor for the reason TenantRequiredInterceptor is one: it needs the verified `req.user`. It awaits the read:
 * inside an rxjs `from(...)` the handler would run outside the tenant context TenantInterceptor opened.
 */
@Injectable()
export class AccessInterceptor implements NestInterceptor {
  constructor(private readonly prisma: PrismaService) {}

  async intercept(context: ExecutionContext, next: CallHandler) {
    if (context.getType() !== "http") return next.handle();
    const user = context.switchToHttp().getRequest()?.user as JwtPayload | undefined;
    if (user?.role !== UserRole.OPERATOR) return next.handle();
    // Before the row read: sign-in is open and its user carries no `sub`.
    const open = OPEN_HANDLERS[`${context.getClass().name}.${context.getHandler().name}`];
    if (open && !open.payments) return next.handle();
    if (await this.mayRun(user, !!open?.payments)) return next.handle();
    throw new ForbiddenException({
      statusCode: 403,
      code: API_ERROR_CODES.ACCESS_NOT_INCLUDED,
      message: "This isn't part of your access. Ask your account admin.",
    });
  }

  /** Base client with an explicit tenant, deleted rows included: someone removed keeps the limit; no row is a refusal. */
  private async mayRun({ sub, tenantId }: JwtPayload, payments: boolean): Promise<boolean> {
    if (!sub || !tenantId) return false;
    const row = await this.prisma.user.findFirst({
      where: { id: sub, tenantId },
      select: { deniedCapabilities: true },
    });
    if (!row) return false;
    const access = accessOf(row);
    return !access || (payments && access === "INVOICES_AND_PAYMENTS");
  }
}
