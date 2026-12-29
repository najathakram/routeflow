import type { ExecutionContext } from "@nestjs/common";
import { defer, lastValueFrom } from "rxjs";
import type { PrismaService } from "../../../prisma/prisma.service";
import { AccessInterceptor } from "../access.interceptor";

type Req = { body?: unknown; query?: unknown; params?: Record<string, string> };

/** Runs `handler` behind the real AccessInterceptor as one signed-in person: `key` is "Controller.method". */
export async function runAs(
  prisma: unknown,
  user: object,
  key: string,
  req: Req,
  handler: (user: any, query: any) => unknown,
): Promise<any> {
  const [cls, name] = key.split(".") as [string, string];
  const request = { query: {}, params: {}, ...req, user: { ...user } };
  const context = {
    getType: () => "http",
    getClass: () => ({ name: cls }),
    getHandler: () => ({ name }),
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  const gate = new AccessInterceptor(prisma as PrismaService);
  const handle = () => defer(async () => handler(request.user, request.query));
  return lastValueFrom(await gate.intercept(context, { handle }));
}
