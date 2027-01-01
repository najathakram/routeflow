import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { from, map, switchMap } from "rxjs";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { permissionDeniedException } from "../auth/permissions/permission-errors";
import { priceEditRefusal } from "../orders/staff-override";
import { PrismaService } from "../prisma/prisma.service";
import { costVisibleFor, mayHoldAnyOf } from "./cost-read-viewer";
import { COST_READ_KEY, costNeededForReport, type CostReadTreatment } from "./cost-fields";

/**
 * W-2234: applies `@CostRead` to every handler that carries it, whatever PERMISSIONS_MODE says. It is an interceptor
 * (not a guard) because it must see `req.user`, which the controller-level JwtAuthGuard sets after any global guard.
 * A handler without the decorator costs one metadata lookup and nothing else.
 */
@Injectable()
export class CostReadInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    const treatment = this.reflector.get<CostReadTreatment | undefined>(
      COST_READ_KEY,
      context.getHandler(),
    );
    if (!treatment) return next.handle();
    const user = context.switchToHttp().getRequest().user as JwtPayload | undefined;

    if (typeof treatment === "function") {
      const redact = treatment as (body: unknown) => unknown;
      return from(costVisibleFor(this.prisma, user)).pipe(
        switchMap((visible) => next.handle().pipe(map((body) => (visible ? body : redact(body))))),
      );
    }
    const allowed =
      treatment === "refuse"
        ? costVisibleFor(this.prisma, user)
        : mayHoldAnyOf(this.prisma, user, treatment === "price" ? ["PRICING"] : treatment.anyOf);
    return from(allowed).pipe(
      switchMap((ok) => {
        if (ok) return next.handle();
        if (treatment === "price") throw priceEditRefusal();
        throw treatment === "refuse"
          ? costNeededForReport()
          : permissionDeniedException([...treatment.anyOf]);
      }),
    );
  }
}
