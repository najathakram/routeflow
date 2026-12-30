jest.mock("@sentry/node", () => ({ captureException: jest.fn() }));
// @LeaderCron wraps runDailyOrders in an advisory lock; no DB here, so a pass-through.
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
import * as Sentry from "@sentry/node";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { AuditService } from "../audit/audit.service";
import { IdempotencyService } from "../common/idempotency.service";
import { NotificationsService } from "../notifications/notifications.service";
import { OrdersService } from "../orders/orders.service";
import { oversellReaderOffProvider } from "../orders/testing/policy-reader-provider";
import { PrismaService } from "../prisma/prisma.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { OrderTemplatesService } from "./order-templates.service";
import { regulatedGateOpenProvider } from "./testing/regulated-gate-open-provider";

/**
 * W-3672: an error in one business (its templates or "already made today" read, or an order) never ends the standing
 * order run for the others. It gets one more try after the pause; failing again, its operators get one notice.
 * Businesses A (templates a1, a2) and B (b1), A first. The real TenantContextService says whose read it is.
 */
type Step = "templates" | "count" | "made:a1" | "made:a2";
const RUN = new Date("2027-01-01T06:00:00Z");
const pricesDown = () =>
  new ServiceUnavailableException({ code: API_ERROR_CODES.CUSTOMER_PRICES_UNAVAILABLE });

describe("OrderTemplatesService: one business's error stays its own (W-3672)", () => {
  let service: OrderTemplatesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let made: string[];
  let summary: jest.SpyInstance;
  let createOrder: jest.SpyInstance;
  let notices: Array<{ to: string; body: string }>;
  const sendToUser = jest.fn();
  /** How many more times each read of business A throws. */
  let failing: Partial<Record<Step, number>>;

  beforeEach(async () => {
    jest.clearAllMocks();
    made = [];
    notices = [];
    failing = {};
    prisma = createMockPrisma();
    const ctx = new TenantContextService();
    const read = <T>(step: string, value: T): T => {
      const left = failing[step as Step] ?? 0;
      if (ctx.get() !== "A" || left === 0) return value;
      failing[step as Step] = left - 1;
      throw new Error(`connection lost (${step})`);
    };
    const mod = await Test.createTestingModule({
      providers: [
        OrderTemplatesService,
        regulatedGateOpenProvider,
        oversellReaderOffProvider,
        { provide: PrismaService, useValue: prisma },
        { provide: TenantContextService, useValue: ctx },
        { provide: SystemConfigService, useValue: {} },
        { provide: OrdersService, useValue: {} },
        { provide: AuthorizationGuardService, useValue: {} },
        { provide: NotificationsService, useValue: { sendToUser } },
        { provide: AuditService, useValue: {} },
        { provide: SellingRestrictionsService, useValue: {} },
      ],
    }).compile();
    service = mod.get(OrderTemplatesService);

    const template = (id: string) => ({ id, name: id, customerId: `c-${id}`, items: [] });
    const templates: Record<string, object[]> = {
      A: [template("a1"), template("a2")],
      B: [template("b1")],
    };
    prisma.getTenantId.mockImplementation(() => ctx.get());
    prisma.tenant.findMany.mockImplementation((async ({ where }: any) =>
      where.status === "ACTIVE" ? [{ id: "A" }, { id: "B" }] : []) as never);
    prisma.orderTemplate.findMany.mockImplementation(async () =>
      read("templates", templates[ctx.get()]),
    );
    prisma.orderTemplate.count.mockImplementation(async () => read("count", 0));
    prisma.order.findFirst.mockImplementation(async ({ where }: any) =>
      read(`made:${where.templateId}`, null),
    );
    prisma.user.findMany.mockImplementation(async ({ where }: any) => [
      { id: `op-${where.tenantId}` },
    ]);
    sendToUser.mockImplementation(async (to: string, { body }: { body: string }) => {
      notices.push({ to, body });
    });
    createOrder = jest
      .spyOn(service as any, "createOrderFromTemplate")
      .mockImplementation(async (t: any) => {
        made.push(t.id);
        return { id: `o-${t.id}`, status: "PENDING" };
      });
    jest.spyOn(service as any, "pause").mockResolvedValue(undefined);
    summary = jest.spyOn((service as any).logger, "log").mockImplementation(() => undefined);
    jest.spyOn((service as any).logger, "error").mockImplementation(() => undefined);
  });

  const ONE_NOTICE = [
    {
      to: "op-A",
      body:
        "Some of today's standing orders may not have been placed. Check today's orders first, then use " +
        '"Generate order now" on the customer\'s page for any that are missing.',
    },
  ];

  it.each<Step>(["templates", "made:a1", "made:a2"])(
    "%s fails once: every order is made exactly once, nobody is told",
    async (step) => {
      failing = { [step]: 1 };
      await service.generateDailyOrders(RUN);
      expect([...made].sort()).toEqual(["a1", "a2", "b1"]);
      expect(notices).toEqual([]);
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect((service as any).pause).toHaveBeenCalledTimes(1);
      expect(summary).toHaveBeenLastCalledWith(expect.stringContaining("3 created, 0 skipped"));
    },
  );

  it.each<[Step, string[]]>([
    ["templates", ["b1"]],
    ["made:a1", ["b1"]],
    ["made:a2", ["a1", "b1"]],
  ])(
    "%s fails twice: the other business has its order, A gets one notice",
    async (step, orders) => {
      failing = { [step]: 2 };
      await service.generateDailyOrders(RUN);
      expect(made).toEqual(orders);
      expect(notices).toEqual(ONE_NOTICE);
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    },
  );

  it("the count for the log line always fails: every order is made, no second try, nobody is told", async () => {
    failing = { count: 9 };
    await service.generateDailyOrders(RUN);
    expect(made).toEqual(["a1", "a2", "b1"]);
    expect((service as any).pause).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });

  it("fails twice: B's held order is still tried again and its credit notice still sent", async () => {
    failing = { templates: 2 };
    createOrder
      .mockRejectedValueOnce(pricesDown())
      .mockResolvedValueOnce({ id: "o-b1", status: "DRAFT" });
    await service.generateDailyOrders(RUN);
    expect(createOrder).toHaveBeenCalledTimes(2);
    expect(notices).toEqual([
      ...ONE_NOTICE,
      { to: "op-B", body: expect.stringContaining("1 standing order(s) were held for credit") },
    ]);
  });

  it("stops after a held template: the second try leaves it to the held retry, made once", async () => {
    failing = { "made:a2": 1 };
    createOrder.mockRejectedValueOnce(pricesDown());
    await service.generateDailyOrders(RUN);
    expect([...made].sort()).toEqual(["a1", "a2", "b1"]);
    expect(createOrder.mock.calls.filter(([t]) => t.id === "a1")).toHaveLength(2);
    expect(notices).toEqual([]);
  });

  it("stops after a failed template: that one is tried once more too, one failed notice after it", async () => {
    failing = { "made:a2": 1 };
    createOrder
      .mockRejectedValueOnce(new Error("bad line")) // a1
      .mockImplementationOnce(async () => made.push("b1") && { id: "o-b1" })
      .mockImplementationOnce(async () => made.push("a2") && { id: "o-a2" })
      .mockRejectedValueOnce(new Error("bad line")); // a1 again
    await service.generateDailyOrders(RUN);
    expect(made).toEqual(["b1", "a2"]);
    expect(createOrder).toHaveBeenCalledTimes(4);
    expect(notices).toEqual([{ to: "op-A", body: expect.stringContaining('"a1" failed') }]);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it("a draft held for credit was saved but its answer lost: the credit notice still goes out", async () => {
    createOrder
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValueOnce({ id: "o-a2", status: "PENDING" })
      .mockResolvedValueOnce({ id: "o-b1", status: "PENDING" })
      .mockImplementationOnce(async (...args: any[]) => {
        args[4].replayed = true; // the second try finds the saved draft
        return { id: "o-a1", status: "DRAFT" };
      });
    await service.generateDailyOrders(RUN);
    expect(notices).toEqual([
      { to: "op-A", body: expect.stringContaining("1 standing order(s) were held for credit") },
    ]);
  });

  it.each([
    ["the push", () => sendToUser.mockRejectedValue(new Error("push down"))],
    ["the list of operators", () => prisma.user.findMany.mockRejectedValue(new Error("db down"))],
  ])("%s fails while telling A: the run still ends normally", async (_what, breakIt) => {
    failing = { templates: 2 };
    breakIt();
    await expect(service.generateDailyOrders(RUN)).resolves.toBeUndefined();
    expect(made).toEqual(["b1"]);
    expect(summary).toHaveBeenLastCalledWith(expect.stringContaining("1 created"));
  });

  it("W-3673: B finished, A failed twice with nobody told: the next run takes A only", async () => {
    const keys = new Set<string>();
    jest
      .spyOn(IdempotencyService.prototype, "checkOrThrow")
      .mockImplementation(async (key, tenant) => (keys.has(`${tenant} ${key}`) as never) || null);
    jest
      .spyOn(IdempotencyService.prototype, "saveOrThrow")
      .mockImplementation(async (key, tenant) => void keys.add(`${tenant} ${key}`));
    failing = { templates: 2 };
    prisma.user.findMany.mockRejectedValueOnce(new Error("db down"));
    await service.generateDailyOrders(RUN);
    expect(made).toEqual(["b1"]);
    expect([...keys]).toEqual(["B done:2027-01-01"]);
    await service.generateDailyOrders(new Date("2027-01-01T08:00:00Z"));
    expect(made).toEqual(["b1", "a1", "a2"]);
    expect(notices).toEqual([]);
    jest.restoreAllMocks();
  });

  it("without an error and without a tick: no pause, no notice", async () => {
    await service.generateDailyOrders();
    expect(made).toEqual(["a1", "a2", "b1"]);
    expect((service as any).pause).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });
});
