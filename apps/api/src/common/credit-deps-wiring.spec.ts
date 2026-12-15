// W-2191: the optional credit collaborators of RoutesService and OrdersService must resolve in the REAL module graph. Both
// are @Optional (a spec builds the service without them), so a module that forgets to import PolicyModule or BillingModule
// compiles and boots, and the credit check silently reads as unset. Built the way app-module-compile.spec.ts builds the app
// (RoutesModule alone needs the whole infrastructure, so the same AppModule graph with Postgres and the queues stubbed).
import { Test } from "@nestjs/testing";
import { getQueueToken } from "@nestjs/bull";
import { AppModule } from "../app.module";
import { PrismaService } from "../prisma/prisma.service";

import { StaffAccountMailProcessor } from "../auth/staff-account-mail.processor";
import { BuyerAccountMailProcessor } from "../buyer/buyer-account-mail.processor";
import { SignupMailProcessor } from "../tenants/signup-mail.processor";
import { RoutesService } from "../routes/routes.service";
import { OrdersService } from "../orders/orders.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { PolicyService } from "../policy/policy.service";

const queueStub = () => ({
  add: jest.fn().mockResolvedValue(undefined),
  process: jest.fn(),
  on: jest.fn(),
  close: jest.fn(),
});
const BULL_QUEUE_KEY = "bull:module_queue";
const queueNameOf = (processor: object): string =>
  Reflect.getMetadata(BULL_QUEUE_KEY, processor).name;

describe("credit collaborators resolve in the real module graph (W-2191)", () => {
  const ORIGINAL_ENV = process.env;
  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  /** Builds the real AppModule with Postgres and every Bull queue stubbed; `queues` holds the account-mail stubs by name. */
  async function compileApp() {
    // passport-jwt's Strategy constructors (JwtStrategy, BuyerJwtStrategy) throw synchronously
    // when secretOrKey is empty, so a fresh clone/CI running this spec with no .env needs a
    // dummy value here — this must never be a real secret. Set before `.compile()` so Nest's
    // ConfigModule loader (`configuration()`, called lazily during compile) reads it in time;
    // module imports above are just class/decorator declarations, no env reads happen at import.
    process.env = { ...ORIGINAL_ENV };
    process.env.JWT_SECRET = "test-only-app-module-compile-spec-secret";
    process.env.JWT_REFRESH_SECRET = "test-only-app-module-compile-spec-refresh-secret";

    const prismaStub = {
      $connect: jest.fn().mockResolvedValue(undefined),
      $disconnect: jest.fn().mockResolvedValue(undefined),
      $on: jest.fn(),
      $transaction: jest.fn(),
      $executeRaw: jest.fn(),
      $queryRaw: jest.fn(),
      getTenantId: jest.fn().mockReturnValue(null),
      tenantTransaction: jest.fn(),
    };
    const invoiceQueueStub = queueStub();

    const builder = Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue(prismaStub)
      // SA-823: the product-import queue, the same stub (no Redis connection)
      .overrideProvider(getQueueToken("product-import"))
      .useValue(invoiceQueueStub)
      // W-1437 A3: the history-import staging queue, same stub
      .overrideProvider(getQueueToken("legacy-import-stage"))
      .useValue(invoiceQueueStub);
    // The account-mail queues: named by the processor that listens on each, one stub apiece.
    let withQueues = builder;
    for (const processor of [
      StaffAccountMailProcessor,
      BuyerAccountMailProcessor,
      SignupMailProcessor,
    ]) {
      const name = queueNameOf(processor);
      const stub = queueStub();
      withQueues = withQueues.overrideProvider(getQueueToken(name)).useValue(stub);
    }
    return withQueues.compile();
  }

  it("RoutesService and OrdersService hold the entitlements and the policy store", async () => {
    const moduleRef = await compileApp();
    for (const Svc of [RoutesService, OrdersService]) {
      const svc = moduleRef.get(Svc, { strict: false }) as unknown as Record<string, unknown>;
      expect(svc.entitlements).toBeInstanceOf(EntitlementsService);
      expect(svc.policies).toBeInstanceOf(PolicyService);
    }
    await moduleRef.close();
  }, 60000);
});
