jest.mock("../orders/order-stock", () => ({
  decrementStockForSale: jest.fn().mockResolvedValue(undefined),
}));
// @LeaderCron wraps runDailyOrders in an advisory lock; no DB here, so a pass-through.
jest.mock("../common/db-locks", () => ({
  withAdvisoryLock: async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
  LockTimeoutError: class extends Error {},
  LockUnavailableError: class extends Error {},
}));

import { readFileSync } from "fs";
import { join } from "path";
import { Test } from "@nestjs/testing";
import { AuditService } from "../audit/audit.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { NotificationsService } from "../notifications/notifications.service";
import { OrdersService } from "../orders/orders.service";
import { oversellReaderOffProvider } from "../orders/testing/policy-reader-provider";
import { PrismaService } from "../prisma/prisma.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { OrderTemplatesService } from "./order-templates.service";
import { STANDING_RUN_HOURS } from "./standing-run";
import { regulatedGateOpenProvider } from "./testing/regulated-gate-open-provider";

/**
 * W-3534: a business's standing orders are made at the first of the three daily runs (06:00, 08:00, 10:00 UTC) at which
 * its own calendar shows that day, once a day. The order table is a small list that applies the real `where`, so "already
 * made?" is answered by the condition the service sends and not by a canned row.
 */
type Row = {
  templateId: string;
  status: string;
  createdAt: Date;
  requestedDeliveryDate: Date | null;
};
const inRange = (value: Date | null, range?: Date | { gte?: Date; lt?: Date }): boolean =>
  !range ||
  (range instanceof Date
    ? value?.getTime() === range.getTime()
    : value !== null && (!range.gte || value >= range.gte) && (!range.lt || value < range.lt));
const matches = (row: Row, where: any): boolean =>
  (!where.templateId || row.templateId === where.templateId) &&
  (!where.status || row.status !== where.status.not) &&
  inRange(row.createdAt, where.createdAt) &&
  inRange(row.requestedDeliveryDate, where.requestedDeliveryDate);

describe("OrderTemplatesService: standing orders on the business's own day (W-3534)", () => {
  let service: OrderTemplatesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let rows: Row[];

  beforeEach(async () => {
    jest.clearAllMocks();
    rows = [];
    prisma = createMockPrisma();
    const ordersService = {
      mergeAllPendingForCustomer: jest.fn().mockResolvedValue(null),
      loadActivePromotions: jest.fn().mockResolvedValue([]),
      getCustomerPriceHistory: jest.fn().mockResolvedValue({}),
      resolveBuyerLinePrice: (...a: any[]) =>
        (OrdersService.prototype as any).resolveBuyerLinePrice(...a),
    };
    const stubs: Array<[any, object]> = [
      [PrismaService, prisma],
      [TenantContextService, { run: (_id: string, fn: () => unknown) => fn() }],
      [SystemConfigService, { get: async () => "0", getAll: async () => ({}) }],
      [OrdersService, ordersService],
      [AuthorizationGuardService, { checkAuthorized: async () => ({ blocked: [] }) }],
      [NotificationsService, { sendToCustomer: async () => 1, sendToUser: async () => 1 }],
      [AuditService, { log: async () => undefined }],
      [
        SellingRestrictionsService,
        {
          assertLinesSellable: async () => undefined,
          checkLinesSellable: async () => ({ outcome: "ALLOW", reasons: [] }),
        },
      ],
    ];
    const mod = await Test.createTestingModule({
      providers: [
        OrderTemplatesService,
        regulatedGateOpenProvider,
        oversellReaderOffProvider,
        ...stubs.map(([provide, useValue]) => ({ provide, useValue })),
      ],
    }).compile();
    service = mod.get(OrderTemplatesService);

    const template = {
      id: "t1",
      customerId: "c1",
      name: "Weekly",
      isActive: true,
      createdByRole: "OPERATOR",
      itemsEditedByRole: "OPERATOR",
      items: [{ productId: "p1", qty: 3, notes: null }],
    };
    prisma.getTenantId.mockReturnValue("test-tenant");
    prisma.tenant.findMany.mockResolvedValue([{ id: "test-tenant" }]);
    prisma.orderTemplate.findMany.mockResolvedValue([template]);
    prisma.orderTemplate.count.mockResolvedValue(0);
    prisma.customer.findUnique.mockResolvedValue({ id: "c1", pricingTier: 1 });
    prisma.customer.findFirst.mockResolvedValue({ fulfillPath: "ROUTE" });
    prisma.product.findMany.mockResolvedValue([
      { id: "p1", pricePerUnit: 10, unitsPerBox: null, trackedCategoryId: null },
    ]);
    prisma.order.findFirst.mockImplementation(async ({ where }: any) => {
      return rows.find((row) => matches(row, where)) ?? null;
    });
    prisma.order.create.mockImplementation(async ({ data }: any) => {
      rows.push({ status: "PENDING", ...data });
      return { id: `o${rows.length}`, ...data };
    });
  });

  afterEach(() => jest.useRealTimers());

  /** One run of the job at `at`; the answer is how many orders THIS run made. */
  const runAt = async (zone: string | null, at: string): Promise<number> => {
    jest.useFakeTimers({
      now: new Date(at),
      doNotFake: ["setTimeout", "setInterval", "setImmediate", "nextTick", "queueMicrotask"],
    });
    prisma.tenantConfig.findUnique.mockResolvedValue({ timezone: zone });
    const before = prisma.order.create.mock.calls.length;
    await service.runDailyOrders();
    return prisma.order.create.mock.calls.length - before;
  };
  /** The three runs of one UTC day. */
  const runDay = async (zone: string | null, day: string): Promise<number[]> => {
    const made: number[] = [];
    for (const hour of ["06", "08", "10"]) made.push(await runAt(zone, `${day}T${hour}:00:00Z`));
    return made;
  };
  const pressed = (createdAt: string, dated: string, status = "PENDING") =>
    rows.push({
      templateId: "t1",
      status,
      createdAt: new Date(createdAt),
      requestedDeliveryDate: new Date(dated),
    });

  const LA = "America/Los_Angeles";
  const PHOENIX = "America/Phoenix";

  it("Los Angeles, Friday Jan 1: nothing at 06:00 UTC, still Thursday evening there", async () => {
    expect(await runAt(LA, "2027-01-01T06:00:00Z")).toBe(0);
    // passed by before anything is read or counted
    expect(prisma.orderTemplate.findMany).not.toHaveBeenCalled();
    expect(prisma.orderTemplate.count).not.toHaveBeenCalled();
  });

  it("Los Angeles, 08:00 UTC: Friday's order, made at midnight there, for Jan 1", async () => {
    expect(await runAt(LA, "2027-01-01T08:00:00Z")).toBe(1);
    expect(rows[0].createdAt).toEqual(new Date("2027-01-01T08:00:00.000Z"));
    expect(rows[0].requestedDeliveryDate).toEqual(new Date("2027-01-01T00:00:00.000Z"));
    expect(prisma.orderTemplate.findMany.mock.calls[0][0].where.daysOfWeek).toEqual({ has: 5 });
  });

  it.each([
    ["America/Phoenix", "2027-01-01", [0, 1, 0]],
    ["America/Denver", "2027-01-01", [0, 1, 0]],
    ["America/Anchorage", "2027-01-01", [0, 0, 1]],
    ["Pacific/Honolulu", "2027-01-01", [0, 0, 1]],
    ["America/Los_Angeles", "2027-07-02", [0, 1, 0]],
    // unchanged from the single 06:00 run
    ["America/Denver", "2027-07-02", [1, 0, 0]],
    ["America/New_York", "2027-01-01", [1, 0, 0]],
    ["America/New_York", "2027-07-02", [1, 0, 0]],
    ["America/Chicago", "2027-01-01", [1, 0, 0]],
    ["America/Chicago", "2027-07-02", [1, 0, 0]],
    ["Australia/Sydney", "2027-01-01", [1, 0, 0]],
    [null, "2027-01-01", [1, 0, 0]],
  ])("%s on %s: orders made at 06:00, 08:00 and 10:00 UTC are %j", async (zone, day, made) => {
    // each run alone, so "already made" cannot hide a run that should have passed the business by
    const alone: number[] = [];
    for (const hour of ["06", "08", "10"]) {
      rows = [];
      alone.push(await runAt(zone, `${day}T${hour}:00:00Z`));
    }
    expect(alone).toEqual(made);
    rows = [];
    expect(await runDay(zone, day)).toEqual(made);
  });

  it.each(
    ["2027-03-14", "2027-11-07"].flatMap((day) =>
      ["New_York", "Chicago", "Denver", "Phoenix", "Los_Angeles", "Anchorage"]
        .map((city) => `America/${city}`)
        .concat("Pacific/Honolulu")
        .map((zone) => [day, zone]),
    ),
  )("the clock changes on %s in %s: one order that day", async (day, zone) => {
    expect((await runDay(zone, day)).reduce((a, b) => a + b, 0)).toBe(1);
  });

  // An order from this template that exists before the run: what it is, who, made at, dated, the run, orders the run makes.
  it.each([
    // the evening before: that day's order, so the morning's is still made (owner, Dec 29)
    ["pressed at 11 PM", LA, "2027-01-01T07:00Z", "2026-12-31", "08", 1],
    ["pressed at 5 PM", LA, "2027-01-01T01:00Z", "2026-12-31", "08", 1],
    ["pressed at 8 PM", "America/New_York", "2027-01-01T01:00Z", "2026-12-31", "06", 1],
    // a cart that joined it gave it another day
    ["pressed at 10:30 PM, moved to Monday", LA, "2027-01-01T06:30Z", "2027-01-04", "08", 1],
    ["pressed at 12:30 AM, moved to Monday", PHOENIX, "2027-01-01T07:30Z", "2027-01-04", "08", 1],
    ["pressed at 5 PM, moved to Friday", LA, "2027-01-01T01:00Z", "2027-01-01", "08", 0],
    ["pressed on Tuesday, moved to Friday", LA, "2026-12-30T01:00Z", "2027-01-01", "08", 1],
  ])("Friday Jan 1, %s (%s)", async (_what, zone, createdAt, dated, hour, made) => {
    pressed(createdAt, dated);
    expect(await runAt(zone, `2027-01-01T${hour}:00:00Z`)).toBe(made);
    // when Friday's order is made, both checks passed: the unlocked one and the one under the template's row lock
    expect(prisma.order.findFirst).toHaveBeenCalledTimes(made ? 2 : 1);
  });

  it("the same run twice makes one order", async () => {
    expect(await runAt(LA, "2027-01-01T08:00:00Z")).toBe(1);
    expect(await runAt(LA, "2027-01-01T08:00:30Z")).toBe(0);
  });

  it("Los Angeles, the old version made Friday's order at 06:00 UTC: not made again at 08:00", async () => {
    pressed("2027-01-01T06:00:00Z", "2027-01-01");
    expect(await runAt(LA, "2027-01-01T08:00:00Z")).toBe(0);
  });

  it("Phoenix, pressed after midnight and before the run: that is Friday's order, cancelled or not", async () => {
    pressed("2027-01-01T07:30:00Z", "2027-01-01");
    expect(await runAt(PHOENIX, "2027-01-01T08:00:00Z")).toBe(0);
    rows[0].status = "CANCELLED";
    expect(await runAt(PHOENIX, "2027-01-01T08:00:00Z")).toBe(0);
  });

  it("Phoenix, pressed after midnight while the run is on: the check under the lock sees it", async () => {
    pressed("2027-01-01T07:59:59Z", "2027-01-01");
    prisma.order.findFirst.mockResolvedValueOnce(null); // not committed yet at the unlocked check
    expect(await runAt(PHOENIX, "2027-01-01T08:00:00Z")).toBe(0);
    expect(prisma.order.findFirst).toHaveBeenCalledTimes(2);
  });

  it("the cron's text and STANDING_RUN_HOURS name the same hours, in UTC, under the unchanged job name", () => {
    const source = readFileSync(join(__dirname, "order-templates.service.ts"), "utf8");
    expect(STANDING_RUN_HOURS).toEqual([6, 8, 10]);
    expect(source).toContain(
      `@LeaderCron("0 ${STANDING_RUN_HOURS.join(",")} * * *", "order-templates.generateDailyOrders", { timeZone: "UTC" })\n  async runDailyOrders()`,
    );
  });
});
