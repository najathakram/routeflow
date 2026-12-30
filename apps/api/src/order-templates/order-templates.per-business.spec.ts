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
 * W-3672: an error in one business (its zone, templates, count or "already made today" read) never ends the standing
 * order run for the others. It gets one more try after the pause; failing again, its operators get one notice.
 * Businesses A (templates a1, a2) and B (b1), A first. The real TenantContextService says whose read it is.
 */
type Step = "zone" | "templates" | "count" | "made:a1" | "made:a2";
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
    prisma.tenant.findMany.mockResolvedValue([{ id: "A" }, { id: "B" }]);
    prisma.tenantConfig.findUnique.mockImplementation(async () => read("zone", { timezone: null }));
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
        "Some of today's standing orders may not have been placed. Check Standing orders on your customers' pages " +
        'and use "Generate order now" for any that are missing.',
    },
  ];

  it.each<Step>(["zone", "templates", "count", "made:a1", "made:a2"])(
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
    ["zone", ["b1"]],
    ["templates", ["b1"]],
    ["count", ["b1"]],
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

  it("stops after a failed template: one failed notice, not tried again", async () => {
    failing = { "made:a2": 1 };
    createOrder.mockRejectedValueOnce(new Error("bad line"));
    await service.generateDailyOrders(RUN);
    expect([...made].sort()).toEqual(["a2", "b1"]);
    expect(notices).toEqual([{ to: "op-A", body: expect.stringContaining('"a1" failed') }]);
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

  it("without an error: no pause, no notice; a run without a tick reads no zone", async () => {
    await service.generateDailyOrders();
    expect(made).toEqual(["a1", "a2", "b1"]);
    expect(prisma.tenantConfig.findUnique).not.toHaveBeenCalled();
    expect((service as any).pause).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });
});
