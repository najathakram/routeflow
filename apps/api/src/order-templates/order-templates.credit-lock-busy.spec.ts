/**
 * W-2197: under Block, a busy `customer-credit` lock (the coded 503 after the 5 s wait) must not lose a standing order's day.
 * The 06:00 cron treats it like the held-for-prices 503: one re-attempt after the backoff, never counted failed, and when the
 * retry is still busy the operators are told the order was not placed and to use Generate now. Any other error, twice, is failed.
 */
// @LeaderCron wraps the tick in a Postgres advisory lock (common/cron-lock.ts). There is no database here,
// so the lock is a PASS-THROUGH that still runs the body (same mock as order-templates.removed-customer.spec.ts).
jest.mock("../common/db-locks", () => ({
  withAdvisoryLock: async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
  LockTimeoutError: class extends Error {},
  LockUnavailableError: class extends Error {},
}));

import { ServiceUnavailableException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { regulatedGateOpenProvider } from "./testing/regulated-gate-open-provider";
import { oversellReaderOffProvider } from "../orders/testing/policy-reader-provider";
import { OrderTemplatesService } from "./order-templates.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { OrdersService } from "../orders/orders.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { NotificationsService } from "../notifications/notifications.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { AuditService } from "../audit/audit.service";
import { creditLockBusy } from "../orders/credit-sites";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { createMockPrisma } from "../testing/prisma-mock";

const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];
const template = (id: string, name: string, customerId: string, businessName: string) => ({
  id,
  customerId,
  name,
  isActive: true,
  daysOfWeek: EVERY_DAY,
  items: [],
  customer: { id: customerId, deletedAt: null, businessName },
});

describe("OrderTemplatesService.generateDailyOrders: credit lock busy (W-2197)", () => {
  let service: OrderTemplatesService;
  let createSpy: jest.SpyInstance;
  let pauseSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;
  const sendToUser = jest.fn();
  const sendToCustomer = jest.fn();

  async function boot(rows: any[]) {
    const prisma = createMockPrisma();
    sendToUser.mockReset().mockResolvedValue(undefined);
    sendToCustomer.mockReset().mockResolvedValue(undefined);
    const mod = await Test.createTestingModule({
      providers: [
        oversellReaderOffProvider,
        OrderTemplatesService,
        regulatedGateOpenProvider,
        { provide: PrismaService, useValue: prisma },
        {
          provide: TenantContextService,
          useValue: { run: jest.fn((_id: string, fn: () => unknown) => fn()) },
        },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue("10"),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: OrdersService, useValue: {} },
        { provide: AuthorizationGuardService, useValue: {} },
        { provide: NotificationsService, useValue: { sendToUser, sendToCustomer } },
        { provide: AuditService, useValue: { log: jest.fn().mockResolvedValue(undefined) } },
        {
          provide: SellingRestrictionsService,
          useValue: {
            assertLinesSellable: jest.fn().mockResolvedValue(undefined),
            checkLinesSellable: jest.fn().mockResolvedValue({ outcome: "ALLOW", reasons: [] }),
          },
        },
      ],
    }).compile();
    service = mod.get(OrderTemplatesService);
    prisma.tenant.findMany.mockResolvedValue([{ id: "tn-1" }] as any);
    prisma.orderTemplate.findMany.mockResolvedValue(rows as any);
    prisma.orderTemplate.count.mockResolvedValue(0);
    prisma.order.findFirst.mockResolvedValue(null); // nothing generated yet today
    prisma.user.findMany.mockResolvedValue([{ id: "op-1" }, { id: "op-2" }] as any);
    (prisma as any).getTenantId = jest.fn().mockReturnValue("tn-1");
    createSpy = jest.spyOn(service as any, "createOrderFromTemplate");
    pauseSpy = jest.spyOn(service as any, "pause").mockResolvedValue(undefined);
    logSpy = jest.spyOn((service as any).logger, "log").mockImplementation(() => undefined);
    jest.spyOn((service as any).logger, "error").mockImplementation(() => undefined);
    jest.spyOn((service as any).logger, "warn").mockImplementation(() => undefined);
  }

  const summary = () =>
    logSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => /complete/.test(m))
      .pop();
  const bodies = () => sendToUser.mock.calls.map((c) => String(c[1].body));

  it("busy on the first attempt, placed on the retry: re-attempted once, not failed, no notice", async () => {
    await boot([template("t1", "Weekly", "c1", "Acme Foods")]);
    createSpy.mockRejectedValueOnce(creditLockBusy()).mockResolvedValueOnce({ id: "o-1" });
    await service.generateDailyOrders();
    expect(createSpy.mock.calls.map((c) => c[0].id)).toEqual(["t1", "t1"]);
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(sendToUser).not.toHaveBeenCalled();
    expect(summary()).toMatch(
      /1 created, 0 skipped, \d+ suppressed \(customer removed\), 0 failed/,
    );
  });

  it("busy twice: skipped, ONE credit notice naming the template and customer, no failed notice", async () => {
    await boot([template("t1", "Weekly", "c1", "Acme Foods")]);
    createSpy.mockRejectedValue(creditLockBusy());
    await service.generateDailyOrders();
    expect(createSpy).toHaveBeenCalledTimes(2); // the attempt and exactly one retry
    expect(sendToUser).toHaveBeenCalledTimes(2); // one notice, delivered to each of the two operators
    for (const body of bodies()) {
      expect(body).toContain('Standing order "Weekly" for Acme Foods');
      expect(body).toContain('use "Generate now"');
      expect(body).toContain("credit was being updated");
      expect(body).not.toMatch(/prices|failed/i);
    }
    expect(sendToCustomer).not.toHaveBeenCalled();
    expect(summary()).toMatch(
      /0 created, 1 skipped, \d+ suppressed \(customer removed\), 0 failed/,
    );
  });

  it("a busy day leaves the template untouched and the next run places its order", async () => {
    await boot([template("t1", "Weekly", "c1", "Acme Foods")]);
    createSpy.mockRejectedValue(creditLockBusy());
    await service.generateDailyOrders();
    // the cron keeps no per-template failure state (no counter, no suspension, no lastFailed): nothing was written to it
    const prisma = (service as any).prisma;
    for (const m of ["update", "updateMany", "upsert"])
      expect(prisma.orderTemplate[m]).not.toHaveBeenCalled();
    for (const m of ["update", "updateMany", "create"])
      expect(prisma.orderTemplateItem[m]).not.toHaveBeenCalled();
    createSpy.mockReset().mockResolvedValue({ id: "o-1" });
    sendToUser.mockClear();
    await service.generateDailyOrders(); // the next 06:00 run: the template is still active and due
    expect(createSpy.mock.calls.map((c) => c[0].id)).toEqual(["t1"]);
    expect(sendToUser).not.toHaveBeenCalled();
    expect(summary()).toMatch(
      /1 created, 0 skipped, \d+ suppressed \(customer removed\), 0 failed/,
    );
  });

  it("a 503 that is not the credit lock (another stock change), twice, is failed", async () => {
    await boot([template("t1", "Weekly", "c1", "Acme Foods")]);
    createSpy.mockRejectedValue(
      new ServiceUnavailableException({
        code: API_ERROR_CODES.LOCK_UNAVAILABLE,
        message: "Another stock change was in progress. Nothing was saved; please retry.",
      }),
    );
    await service.generateDailyOrders();
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(bodies()).toHaveLength(2); // one per operator
    expect(bodies()[0]).toContain("failed and was not placed");
    expect(summary()).toMatch(
      /0 created, 0 skipped, \d+ suppressed \(customer removed\), 1 failed/,
    );
  });

  it("any other error, twice, is failed", async () => {
    await boot([template("t1", "Weekly", "c1", "Acme Foods")]);
    createSpy.mockRejectedValue(new Error("Product p9 not found"));
    await service.generateDailyOrders();
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(bodies()).toHaveLength(2);
    expect(bodies()[0]).toContain("failed and was not placed");
    expect(summary()).toMatch(
      /0 created, 0 skipped, \d+ suppressed \(customer removed\), 1 failed/,
    );
  });
});
