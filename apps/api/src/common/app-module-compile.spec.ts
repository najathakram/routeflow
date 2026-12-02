// Repo-truth guard for the W16 outage class (window 16, 2026-09-12): CrmModule's controller
// applied `AddonGuard` but the module never imported `BillingModule`, the module that provides
// the guard's dependency. Nest's InstanceLoader threw `UnknownDependenciesException` at boot;
// every unit spec mocks at the module boundary so none of them saw it, `check-types` cannot see
// DI scope, and the Docker healthcheck window hid the boot crash until prod answered 502 (fixed
// in #703). `addon-guard-module-import.spec.ts` guards the same incident by reading source text
// for that one shape; this spec instead asks Nest to build the REAL `AppModule` DI graph the
// same way `main.ts` does at boot, so a missing import, wrong `provide` token, or broken
// dependency anywhere in the tree (not just around `AddonGuard`) fails here instead of in prod.
//
// Only genuinely external I/O is stubbed: `PrismaService` (real Postgres via `pg.Pool`) and the
// Bull queues (real Redis via bull's own `ioredis` client, constructed eagerly — see
// bull/lib/queue.js's `getRedisVersion(this.client)` call right after construction). Everything
// else in the graph — including `RedisThrottlerStorage`'s own `new Redis(...)` — resolves
// against the jest-wide `ioredis` -> `test/__mocks__/ioredis.js` moduleNameMapper (see that
// file's header), so no other override is needed to keep this test socket-free.
import { Test } from "@nestjs/testing";
import { getQueueToken } from "@nestjs/bull";
import { AppModule } from "../app.module";
import { PrismaService } from "../prisma/prisma.service";
import { AuthService } from "../auth/auth.service";
import { StaffAccountMailProcessor } from "../auth/staff-account-mail.processor";
import { BuyerAuthService } from "../buyer/buyer-auth.service";
import { BuyerAccountMailProcessor } from "../buyer/buyer-account-mail.processor";
import { TenantsService } from "../tenants/tenants.service";
import { SignupMailProcessor } from "../tenants/signup-mail.processor";

// The metadata keys @nestjs/bull writes (bull.constants.js): the queue a processor listens on, and a handler's job name.
const BULL_QUEUE_KEY = "bull:module_queue";
const BULL_PROCESS_KEY = "bull:module_queue_process";
const queueNameOf = (processor: object): string =>
  Reflect.getMetadata(BULL_QUEUE_KEY, processor).name;
const jobNameOf = (handler: object): string => Reflect.getMetadata(BULL_PROCESS_KEY, handler).name;

const queueStub = () => ({
  add: jest.fn().mockResolvedValue(undefined),
  process: jest.fn(),
  on: jest.fn(),
  close: jest.fn(),
});

describe("AppModule compiles its full DI graph", () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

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
    const queues = new Map<string, ReturnType<typeof queueStub>>();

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
      queues.set(name, stub);
      withQueues = withQueues.overrideProvider(getQueueToken(name)).useValue(stub);
    }
    return { moduleRef: await withQueues.compile(), queues };
  }

  it("resolves every provider without opening a real Postgres or Redis connection", async () => {
    const { moduleRef } = await compileApp();

    expect(moduleRef).toBeDefined();

    await moduleRef.close();
  }, 60000);

  // Each account-mail service must hold the queue its processor listens on and enqueue the job name that processor
  // handles. Both names are read from the decorators, so a rename in one place cannot split them.
  it("wires each account-mail service to the queue and job name of its processor", async () => {
    const { moduleRef, queues } = await compileApp();
    const cases: {
      processor: object;
      handler: object;
      service: unknown;
      request: () => Promise<unknown>;
    }[] = [];
    const staff = moduleRef.get(AuthService, { strict: false });
    cases.push({
      processor: StaffAccountMailProcessor,
      handler: StaffAccountMailProcessor.prototype.passwordReset,
      service: staff,
      request: () => staff.requestPasswordReset("a@example.com"),
    });
    const buyer = moduleRef.get(BuyerAuthService, { strict: false });
    cases.push({
      processor: BuyerAccountMailProcessor,
      handler: BuyerAccountMailProcessor.prototype.passwordReset,
      service: buyer,
      request: () => buyer.requestPasswordReset("a@example.com"),
    });
    const tenants = moduleRef.get(TenantsService, { strict: false });
    cases.push({
      processor: SignupMailProcessor,
      handler: SignupMailProcessor.prototype.resendVerification,
      service: tenants,
      request: () => tenants.resendVerification("a@example.com"),
    });

    for (const c of cases) {
      // the processor is part of the graph
      expect(moduleRef.get(c.processor as never, { strict: false })).toBeDefined();
      const queue = queues.get(queueNameOf(c.processor))!;
      expect(queue).toBeDefined();
      // the service holds that queue's stub
      expect(Object.values(c.service as object)).toContain(queue);
      await c.request();
      expect(queue.add).toHaveBeenCalledTimes(1);
      expect(queue.add.mock.calls[0]![0]).toBe(jobNameOf(c.handler));
    }

    await moduleRef.close();
  }, 60000);
});
