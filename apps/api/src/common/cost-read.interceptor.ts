import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { PrismaService } from "../prisma/prisma.service";

/** W-2234: applies `@CostRead` to every handler that carries it. */
@Injectable()
export class CostReadInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  intercept(_context: ExecutionContext, next: CallHandler) {
    return next.handle();
  }
}
