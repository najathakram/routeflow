import { ExecutionContext, Type } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { UserRole } from "@prisma/client";
import { lastValueFrom, of } from "rxjs";
import { CostReadInterceptor } from "../cost-read.interceptor";

/** A prisma stand-in whose `user` row carries the given denied groups. */
export const prismaDenying = (denied: string[]) => ({
  user: {
    findFirst: jest
      .fn()
      .mockResolvedValue({ deniedPermissionGroups: denied, permissionsVersion: 1 }),
  },
});

/** A fresh principal per call, as JwtStrategy builds one per request. */
export const principal = (role: UserRole) => ({ sub: "u1", tenantId: "t1", role });

/**
 * Runs `Controller.method` through the real `CostReadInterceptor` (real Reflector, real deny-list read against the
 * stand-in), the way the global interceptor sees it. `handler` stands for the controller's result.
 */
export function throughCostRead(
  controller: Type<unknown>,
  method: string,
  user: ReturnType<typeof principal>,
  prisma: unknown,
  handler: jest.Mock = jest.fn().mockReturnValue(of(null)),
) {
  const interceptor = new CostReadInterceptor(new Reflector(), prisma as never);
  const ctx = {
    getHandler: () => (controller.prototype as Record<string, () => unknown>)[method],
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
  return { handler, run: () => lastValueFrom(interceptor.intercept(ctx, { handle: handler })) };
}

/** Same, with a body the handler returns. */
export function readBody(
  controller: Type<unknown>,
  method: string,
  user: ReturnType<typeof principal>,
  prisma: unknown,
  body: unknown,
) {
  return throughCostRead(controller, method, user, prisma, jest.fn().mockReturnValue(of(body)));
}
