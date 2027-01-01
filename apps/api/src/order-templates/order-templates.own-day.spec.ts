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

import { ConflictException } from "@nestjs/common";
import { TenantStatus } from "@prisma/client";
import { readFileSync } from "fs";
import { join } from "path";
import { Test } from "@nestjs/testing";
import { AuditService } from "../audit/audit.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { NotificationsService } from "../notifications/notifications.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { IdempotencyService } from "../common/idempotency.service";
import { OrdersService } from "../orders/orders.service";
import { oversellReaderOffProvider } from "../orders/testing/policy-reader-provider";
import { PrismaService } from "../prisma/prisma.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { OrderTemplatesService } from "./order-templates.service";
import { runHourFor, STANDING_CATCH_UP_HOUR, STANDING_RUN_HOURS } from "./standing-run";
import { regulatedGateOpenProvider } from "./testing/regulated-gate-open-provider";

/**
 * W-3534: a business's standing orders are made at the first of the three daily runs (06:00, 08:00, 10:00 UTC) at which
 * its own calendar shows that day, once a day. The order table is a small list that applies the real `where`, so "already
 * made?" is answered by the condition the service sends and not by a canned row.
 */
type Row = {
  id?: string;
  templateId: string;
  status: string;
  createdAt: Date;
  requestedDeliveryDate: Date | null;
};
const inRange = (
  value: Date | null,
  range?: Date | { gte?: Date; lt?: Date; lte?: Date },
): boolean =>
  !range ||
  (range instanceof Date
    ? value?.getTime() === range.getTime()
    : value !== null &&
      (!range.gte || value >= range.gte) &&
      (!range.lt || value < range.lt) &&
      (!range.lte || value <= range.lte));
const matches = (row: Row, where: any): boolean =>
  (!where.id || row.id === where.id) &&
  (!where.templateId || row.templateId === where.templateId) &&
  (!where.status || row.status !== where.status.not) &&
  inRange(row.createdAt, where.createdAt) &&
  inRange(row.requestedDeliveryDate, where.requestedDeliveryDate);

describe("OrderTemplatesService: standing orders on the business's own day (W-3534)", () => {
  let service: OrderTemplatesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let rows: Row[];
  let keys: Map<string, unknown>; // the shared key table
  const merge = jest.fn();
  const sendToUser = jest.fn();
  const sendToCustomer = jest.fn();
  const checkAuthorized = jest.fn();
  const creditGate = jest.fn();
  /** The server stops at the first step whose name holds this text: that call never answers, nothing after it runs. */
  let stopAt: string | null;
  let stopped: () => void;
  const step = async (name: string): Promise<void> => {
    if (!stopAt || !name.includes(stopAt)) return;
    stopAt = null;
    stopped();
    await new Promise(() => {});
  };
  const template = (id: string) => ({
    id,
    customerId: "c1",
    name: "Weekly",
    isActive: true,
    createdByRole: "OPERATOR",
    itemsEditedByRole: "OPERATOR",
    items: [{ productId: "p1", qty: 3, notes: null }],
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    rows = [];
    keys = new Map();
    stopAt = null;
    jest
      .spyOn(IdempotencyService.prototype, "checkOrThrow")
      .mockImplementation(
        async (key, tenant, scope) => (keys.get(`${tenant} ${scope} ${key}`) as never) ?? null,
      );
    jest
      .spyOn(IdempotencyService.prototype, "saveOrThrow")
      .mockImplementation(async (key, tenant, scope, made) => {
        await step(`save ${key}`);
        keys.set(`${tenant} ${scope} ${key}`, made);
      });
    prisma = createMockPrisma();
    const ordersService = {
      creditGate: creditGate.mockReset().mockResolvedValue(undefined),
      mergeAllPendingForCustomer: merge.mockReset().mockResolvedValue(null),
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
      [AuthorizationGuardService, { checkAuthorized }],
      [NotificationsService, { sendToCustomer, sendToUser }],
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

    jest.spyOn(service as any, "pause").mockResolvedValue(undefined);
    sendToUser.mockReset().mockImplementation(() => step("tell the operators"));
    sendToCustomer.mockReset().mockImplementation(() => step("tell the customer"));
    checkAuthorized.mockReset().mockResolvedValue({ blocked: [] });
    prisma.user.findMany.mockResolvedValue([{ id: "op-1" }]);
    prisma.getTenantId.mockReturnValue("test-tenant");
    prisma.orderTemplate.findMany.mockResolvedValue([template("t1")]);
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
      await step(`order ${data.templateId}`);
      const row = { status: "PENDING", ...data, id: `o${prisma.order.create.mock.calls.length}` };
      rows.push(row);
      return row;
    });
  });

  afterEach(() => jest.useRealTimers());

  /** One run of the job at `at`; the answer is how many orders THIS run made. */
  const runAt = async (
    zone: string | null,
    at: string,
    status: TenantStatus = "ACTIVE",
  ): Promise<number> => {
    jest.useFakeTimers({
      now: new Date(at),
      doNotFake: ["setTimeout", "setInterval", "setImmediate", "nextTick", "queueMicrotask"],
    });
    prisma.tenant.findMany.mockImplementation((async ({ where }: any) =>
      [{ id: "test-tenant", status, config: { timezone: zone } }].filter((t) =>
        where.status.not ? t.status !== where.status.not : t.status === where.status,
      )) as never);
    const before = prisma.order.create.mock.calls.length;
    const stop = new Promise<void>((resolve) => (stopped = resolve));
    await Promise.race([service.runDailyOrders(), stop]);
    return prisma.order.create.mock.calls.length - before;
  };
  /** Every run of one UTC day. */
  const runDay = async (zone: string | null, day: string): Promise<number[]> => {
    const made: number[] = [];
    for (const hour of ["06", "08", "10", "12"])
      made.push(await runAt(zone, `${day}T${hour}:00:00Z`));
    return made;
  };
  const pressed = (createdAt: string, dated: string, status = "PENDING") =>
    rows.push({
      templateId: "t1",
      status,
      createdAt: new Date(createdAt),
      requestedDeliveryDate: new Date(dated),
    });

  /** The key a template's run leaves for the day, and the mark of the finished business. */
  const RUN_KEY = (id: string) => `test-tenant standing-order-run ${id}:2027-01-01`;
  const MARK = RUN_KEY("done");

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
    ["America/Phoenix", "2027-01-01", [0, 1, 0, 0]],
    ["America/Denver", "2027-01-01", [0, 1, 0, 0]],
    ["America/Anchorage", "2027-01-01", [0, 0, 1, 0]],
    ["Pacific/Honolulu", "2027-01-01", [0, 0, 1, 0]],
    ["America/Los_Angeles", "2027-07-02", [0, 1, 0, 0]],
    // unchanged from the single 06:00 run
    ["America/Denver", "2027-07-02", [1, 0, 0, 0]],
    ["America/New_York", "2027-01-01", [1, 0, 0, 0]],
    ["America/New_York", "2027-07-02", [1, 0, 0, 0]],
    ["America/Chicago", "2027-01-01", [1, 0, 0, 0]],
    ["America/Chicago", "2027-07-02", [1, 0, 0, 0]],
    ["Australia/Sydney", "2027-01-01", [1, 0, 0, 0]],
    [null, "2027-01-01", [1, 0, 0, 0]],
  ])(
    "%s on %s: orders made at 06:00, 08:00, 10:00 and 12:00 UTC are %j",
    async (zone, day, made) => {
      expect(await runDay(zone, day)).toEqual(made);
    },
  );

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

  /** The next `times` reads of a key that starts with `start` fail. */
  const unreadable = (start: string, times: number) => {
    const read = jest.spyOn(IdempotencyService.prototype, "checkOrThrow");
    const inner = read.getMockImplementation() as (...args: any[]) => Promise<any>;
    read.mockImplementation(async (...args: any[]) => {
      if (args[0].startsWith(start) && times-- > 0) throw new Error("connection lost");
      return inner(...args);
    });
  };

  // W-3672: an outage. Every read of the one business fails; the list of businesses, read first, came through.
  const outage = () => {
    const down = new Error("connection lost");
    prisma.tenantConfig.findUnique.mockRejectedValue(down);
    prisma.orderTemplate.findMany.mockRejectedValue(down);
  };
  const back = () => prisma.orderTemplate.findMany.mockResolvedValue([template("t1")]);

  it.each([
    ["Los Angeles at 06:00 UTC, still Thursday evening there", LA, "06", 0],
    ["New York at 08:00 UTC, all made at 06:00", "America/New_York", "08", 0],
    ["Los Angeles at 08:00 UTC, its own run", LA, "08", 1],
  ])("an outage, %s", async (_what, zone, hour, notices) => {
    if (hour === "08" && zone !== LA) await runAt(zone, "2027-01-01T06:00:00Z");
    outage();
    expect(await runAt(zone, `2027-01-01T${hour}:00:00Z`)).toBe(0);
    expect(sendToUser).toHaveBeenCalledTimes(notices);
  });

  it("an outage at 06:00 UTC, an evening press, then Los Angeles's own run: one order for each day", async () => {
    outage();
    await runAt(LA, "2027-01-01T06:00:00Z");
    back();
    pressed("2027-01-01T06:30:00Z", "2026-12-31");
    expect(await runAt(LA, "2027-01-01T08:00:00Z")).toBe(1);
    expect(rows.map((row) => row.requestedDeliveryDate?.toISOString().slice(0, 10))).toEqual([
      "2026-12-31",
      "2027-01-01",
    ]);
    expect(sendToUser).not.toHaveBeenCalled();
  });

  it("the connection drops while the only order is being made, and is back after the pause: made once, no notice", async () => {
    prisma.customer.findFirst.mockRejectedValueOnce(new Error("connection lost"));
    expect(await runAt(null, "2027-01-01T06:00:00Z")).toBe(1);
    expect(rows).toHaveLength(1);
    expect(sendToUser).not.toHaveBeenCalled();
  });

  /** The first order is saved, then the connection drops before the answer arrives. */
  const answerLost = () => {
    const inTx = prisma.tenantTransaction.getMockImplementation() as (fn: unknown) => unknown;
    let lost = false;
    prisma.tenantTransaction.mockImplementation(async (fn: unknown, options?: unknown) => {
      const out = await inTx(fn);
      // W-3898: the run's snapshot read is not the save; the save carries options of its own
      if ((options as { isolationLevel?: unknown } | undefined)?.isolationLevel || lost) return out;
      lost = true;
      throw new Error("connection lost");
    });
  };

  it("saved, answer lost, two standing orders for one customer: each made once, nothing folded away and made again", async () => {
    prisma.orderTemplate.findMany.mockResolvedValue([template("t1"), template("t2")]);
    // the merge keeps the newest pending order and deletes the others
    merge.mockImplementation(async () => {
      rows = rows.slice(-1);
      return null;
    });
    answerLost();
    expect(await runAt(null, "2027-01-01T06:00:00Z")).toBe(2);
    expect(prisma.order.create.mock.calls.map(([a]: any[]) => a.data.templateId)).toEqual([
      "t1",
      "t2",
    ]);
    expect(sendToUser).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ["joined to the customer's cart, and deleted by that", () => void (rows = [])],
    ["deleted by a person", () => void (rows = [])],
    ["cancelled by a person", () => void (rows[0].status = "CANCELLED")],
    ["moved to Monday", () => void (rows[0].requestedDeliveryDate = new Date("2027-01-04"))],
  ])("saved, answer lost, then %s before the second try: not made again", async (_what, change) => {
    answerLost();
    (service as any).pause.mockImplementation(async () => change());
    expect(await runAt(LA, "2027-01-01T08:00:00Z")).toBe(1);
    expect([...keys.keys()]).toEqual([RUN_KEY("t1"), MARK]);
    expect(sendToUser).not.toHaveBeenCalled();
  });

  it.each([
    ["once: tried again and made", 1, 1, 0],
    ["twice: not made, one notice", 2, 0, 1],
  ])("the template's key can't be read, %s", async (_what, times, made, notices) => {
    unreadable("t1:", times);
    expect(await runAt(LA, "2027-01-01T08:00:00Z")).toBe(made);
    expect(sendToUser).toHaveBeenCalledTimes(notices);
  });

  it("the run made today's order; a person who presses the button later that day gets one too", async () => {
    await runAt(LA, "2027-01-01T08:00:00Z");
    jest.setSystemTime(new Date("2027-01-01T17:00:00Z"));
    prisma.orderTemplate.findUnique.mockResolvedValue(template("t1"));
    await service.generateOrder("t1");
    expect(rows).toHaveLength(2);
    expect([...keys.keys()]).toEqual([RUN_KEY("t1"), MARK]);
  });

  it.each<[string, (row: Row) => void]>([
    ["left alone", () => {}],
    ["joined to a cart", () => void (rows = [])],
    ["cancelled", (row) => void (row.status = "CANCELLED")],
    ["moved to another day", (row) => void (row.requestedDeliveryDate = new Date("2027-01-05"))],
    ["deleted", () => void (rows = [])],
  ])(
    "the run was missed, a person pressed the button and that order was %s: the catch-up makes no second one",
    async (_what, change) => {
      jest.useFakeTimers({
        now: new Date("2027-01-01T09:00:00Z"),
        doNotFake: ["setTimeout", "setInterval", "setImmediate", "nextTick", "queueMicrotask"],
      });
      prisma.orderTemplate.findUnique.mockResolvedValue(template("t1"));
      await service.generateOrder("t1");
      expect(rows).toHaveLength(1);
      change(rows[0]);
      expect(await runAt(LA, "2027-01-01T10:00:00Z")).toBe(0);
    },
  );

  it("Sydney, pressed at 09:00 on Friday (still Thursday in UTC): its own run at 17:00 makes no second one", async () => {
    jest.useFakeTimers({
      now: new Date("2026-12-31T22:00:00Z"),
      doNotFake: ["setTimeout", "setInterval", "setImmediate", "nextTick", "queueMicrotask"],
    });
    prisma.tenantConfig.findUnique.mockResolvedValue({ timezone: "Australia/Sydney" });
    prisma.orderTemplate.findUnique.mockResolvedValue(template("t1"));
    await service.generateOrder("t1");
    expect(rows[0].requestedDeliveryDate).toEqual(new Date("2027-01-01T00:00:00Z"));
    expect(await runAt("Australia/Sydney", "2027-01-01T06:00:00Z")).toBe(0);
  });

  // W-3673: a run that never came, or stopped half way (a restart, a busy lock pool), is caught up by the day's later runs.
  describe("catch-up (W-3673)", () => {
    const CHICAGO = "America/Chicago";
    const NY = "America/New_York";
    const HONOLULU = "Pacific/Honolulu";
    const at = (hour: string) => `2027-01-01T${hour}:00:00Z`;
    const OLD = new Date("2026-12-01T00:00:00Z");
    type Stored = ReturnType<typeof template> & {
      createdAt: Date;
      updatedAt: Date;
      daysOfWeek: number[];
    };
    let stored: Stored[];
    /** A stored template of customer `c-<id>`, due on Fridays. */
    const add = (id: string, change: Partial<Stored> = {}): Stored => {
      const row = {
        ...template(id),
        customerId: `c-${id}`,
        createdAt: OLD,
        updatedAt: OLD,
        daysOfWeek: [5],
      };
      stored.push({ ...row, ...change });
      return stored[stored.length - 1];
    };
    const madeFor = () => prisma.order.create.mock.calls.map(([a]: any[]) => a.data.templateId);
    const told = () => sendToUser.mock.calls.map(([, note]: any[]) => note.body);
    const MADE_LATE = expect.stringContaining(
      "made later than usual. Check for any you had already typed in",
    );

    beforeEach(() => {
      stored = [];
      prisma.orderTemplate.findMany.mockImplementation(async ({ where }: any) =>
        stored.filter(
          (row) =>
            row.isActive &&
            row.daysOfWeek.includes(where.daysOfWeek.has) &&
            inRange(row.createdAt, where.createdAt) &&
            inRange(row.updatedAt, where.updatedAt),
        ),
      );
      prisma.product.findMany.mockImplementation((async ({ where }: any) =>
        where.id.in.map((id: string) => ({
          id,
          pricePerUnit: 10,
          unitsPerBox: null,
          trackedCategoryId: id === "licensed" ? "cat" : null,
        }))) as never);
      checkAuthorized.mockImplementation(async ({ lines }: any) => ({
        blocked: lines
          .filter((line: any) => line.trackedCategoryId)
          .map(() => ({ trackedCategoryId: "cat", categoryName: "Beer" })),
      }));
    });

    it.each([
      ["Chicago, no run at 06:00", CHICAGO, ["08", "10", "12"], [1, 0, 0]],
      ["Chicago, no run at 06:00 and 08:00", CHICAGO, ["10", "12"], [1, 0]],
      ["Chicago, only the run at 12:00 comes", CHICAGO, ["12"], [1]],
      ["Los Angeles, no run at 08:00", LA, ["06", "10", "12"], [0, 1, 0]],
      ["Honolulu, no run at 10:00", HONOLULU, ["06", "08", "12"], [0, 0, 1]],
      // its calendar never shows the day at a run hour: 10:00 is its run, 12:00 its only catch-up
      ["Pago Pago, no run at 10:00", "Pacific/Pago_Pago", ["06", "08", "12"], [0, 0, 1]],
      // still the target day there
      ["Auckland, no run at 06:00", "Pacific/Auckland", ["10", "12"], [1, 0]],
      // already Saturday there: Friday's order is not made any more
      ["Auckland, only the run at 12:00 comes", "Pacific/Auckland", ["12"], [0]],
      ["Kiritimati, no run at 06:00 and 08:00", "Pacific/Kiritimati", ["10", "12"], [0, 0]],
    ])("%s", async (_what, zone, hours, made) => {
      add("t1");
      const got: number[] = [];
      for (const hour of hours) got.push(await runAt(zone, at(hour)));
      expect(got).toEqual(made);
      for (const row of rows) expect(row.requestedDeliveryDate).toEqual(new Date(at("00")));
      expect(told()).toEqual(rows.length ? [MADE_LATE] : []);
    });

    it("12:00 is no business's own run hour: Pago Pago keeps 10:00", () => {
      expect(runHourFor(new Date(at("00")), "Pacific/Pago_Pago")).toBe(10);
    });

    it.each(["order t1", "order t2", "order t3", "save done"])(
      "a restart at '%s': after the next run each of three customers has exactly one order",
      async (where) => {
        for (const id of ["t1", "t2", "t3"]) add(id);
        stopAt = where;
        await runAt(CHICAGO, at("06"));
        expect(stopAt).toBeNull();
        for (const hour of ["08", "10", "12"]) await runAt(CHICAGO, at(hour));
        expect(rows.map((row) => row.templateId).sort()).toEqual(["t1", "t2", "t3"]);
        expect(told()).toEqual(where === "save done" ? [] : [MADE_LATE]);
      },
    );

    it("a restart after the first of two: the second is made, the first, joined to a cart since, is not, no second licence notice", async () => {
      add("t0", { items: [{ productId: "licensed", qty: 1, notes: null }] });
      add("t1", {
        items: ["p1", "licensed"].map((productId) => ({ productId, qty: 1, notes: null })),
      });
      add("t2");
      stopAt = "order t2";
      await runAt(CHICAGO, at("06"));
      expect(rows.map((row) => row.templateId)).toEqual(["t1"]);
      expect(sendToCustomer.mock.calls.map(([id]) => id)).toEqual(["c-t0", "c-t1"]);
      rows = []; // the customer's cart took t1's order in and deleted its row
      await runAt(CHICAGO, at("08"));
      expect(rows.map((row) => row.templateId)).toEqual(["t2"]);
      expect(sendToCustomer).toHaveBeenCalledTimes(2);
      expect(keys.get(RUN_KEY("t0"))).toEqual({ tenantId: "test-tenant", orderId: null });
    });

    it.each<[string, () => void]>([
      ["untouched", () => undefined],
      ["cancelled", () => void (rows[0].status = "CANCELLED")],
      ["joined to a cart, its row deleted", () => void (rows = [])],
      ["moved to Monday", () => void (rows[0].requestedDeliveryDate = new Date("2027-01-04"))],
    ])(
      "a restart after everything and before the mark, the order %s: no second order, no second notice",
      async (_what, change) => {
        add("t1");
        add("t2", { items: [{ productId: "licensed", qty: 1, notes: null }] });
        add("t3", { items: [{ productId: "p1", qty: 0, notes: null }] }); // fails on every try
        stopAt = "save done";
        expect(await runAt(CHICAGO, at("06"))).toBe(1);
        expect(told()).toEqual([
          expect.stringContaining("skipped 1 unlicensed"),
          expect.stringContaining("failed and was not placed"),
        ]);
        change();
        expect(keys.has(MARK)).toBe(false);
        expect(await runAt(CHICAGO, at("08"))).toBe(0);
        expect(sendToUser).toHaveBeenCalledTimes(2);
        expect(sendToCustomer).toHaveBeenCalledTimes(1);
        expect(keys.has(MARK)).toBe(true);
      },
    );

    it("a template with no order leaves its key after its notice: a restart between the two repeats the notice, never loses it", async () => {
      add("t1", { items: [{ productId: "licensed", qty: 1, notes: null }] });
      stopAt = "save t1";
      await runAt(CHICAGO, at("06"));
      expect(sendToCustomer).toHaveBeenCalledTimes(1);
      await runAt(CHICAGO, at("08"));
      expect(sendToCustomer).toHaveBeenCalledTimes(2);
      await runAt(CHICAGO, at("10"));
      expect(sendToCustomer).toHaveBeenCalledTimes(2);
    });

    it("a template made after the missed run is not for that day; one from before it, and an edited one, are", async () => {
      add("new", { createdAt: new Date("2027-01-01T06:30:00Z") });
      add("old", { updatedAt: new Date("2027-01-01T07:00:00Z") });
      add("before", { createdAt: new Date("2027-01-01T05:59:00Z") });
      await runAt(CHICAGO, at("08"));
      expect(madeFor()).toEqual(["old", "before"]);
    });

    it("...measured against the business's own run hour: Los Angeles, made at 06:30, its run at 08:00 missed", async () => {
      add("t1", { createdAt: new Date("2027-01-01T06:30:00Z") });
      expect(await runAt(LA, at("10"))).toBe(1);
    });

    it("the business's own run takes every template there is", async () => {
      add("t1", { createdAt: new Date("2027-01-01T06:00:01Z") });
      expect(await runAt(CHICAGO, "2027-01-01T06:00:02Z")).toBe(1);
    });

    it.each<[string, Partial<Stored>, () => void]>([
      ["today's weekday added", { daysOfWeek: [1] }, () => stored[0].daysOfWeek.push(5)],
      ["the template switched on", { isActive: false }, () => (stored[0].isActive = true)],
    ])("%s after a finished run: no order today", async (_what, before, change) => {
      add("t1", before);
      expect(await runAt(CHICAGO, at("06"))).toBe(0);
      expect(keys.has(MARK)).toBe(true); // also with nothing due
      change();
      for (const hour of ["08", "10", "12"]) expect(await runAt(CHICAGO, at(hour))).toBe(0);
    });

    it("after a finished run the later ones read no template, make nothing and tell nobody", async () => {
      add("t1");
      expect(await runAt(CHICAGO, at("06"))).toBe(1);
      expect(prisma.orderTemplate.findMany).toHaveBeenCalledTimes(1);
      for (const hour of ["08", "10", "12"]) expect(await runAt(CHICAGO, at(hour))).toBe(0);
      expect(prisma.orderTemplate.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.orderTemplate.count).toHaveBeenCalledTimes(1);
      expect(told()).toEqual([]);
    });

    it.each<TenantStatus>(["TRIAL", "READ_ONLY", "SUSPENDED", "CANCELLED"])(
      "%s at its own hour, active at 09:00: nothing for today, the next due day as usual",
      async (status) => {
        add("t1");
        expect(await runAt(NY, at("06"), status)).toBe(0);
        expect(await runAt(NY, at("10"))).toBe(0);
        expect(await runAt(NY, at("12"))).toBe(0);
        expect(await runAt(NY, "2027-01-08T06:00:00Z")).toBe(1);
      },
    );

    it("not active at a later run only: that run leaves no mark, a missed order is still made", async () => {
      add("t1");
      expect(await runAt(NY, at("08"), "SUSPENDED")).toBe(0);
      expect(await runAt(NY, at("10"))).toBe(1);
    });

    it("the mark is for one day: the next Friday's order is made", async () => {
      add("t1");
      await runAt(CHICAGO, at("06"));
      expect(await runAt(CHICAGO, "2027-01-08T06:00:00Z")).toBe(1);
    });

    it("held for credit, then a restart before anyone is told: the next run tells once", async () => {
      add("t1");
      creditGate.mockRejectedValue(
        new ConflictException({
          code: API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED,
          limit: 1,
          exposure: 2,
        }),
      );
      stopAt = "tell the operators";
      expect(await runAt(CHICAGO, at("06"))).toBe(1);
      expect(rows[0].status).toBe("DRAFT");
      sendToUser.mockClear(); // that one never left
      for (const hour of ["08", "10", "12"]) expect(await runAt(CHICAGO, at(hour))).toBe(0);
      expect(told()).toEqual([expect.stringContaining("1 standing order(s) were held for credit")]);
    });

    it("failed twice and told: not tried again, no second notice", async () => {
      add("t1", { items: [{ productId: "p1", qty: 0, notes: null }] });
      await runAt(CHICAGO, at("06"));
      expect(told()).toEqual([expect.stringContaining("failed and was not placed")]);
      stored[0].items[0].qty = 3;
      expect(await runAt(CHICAGO, at("08"))).toBe(0);
      expect(sendToUser).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["told: left to the operators", false, 0, 1],
      ["nobody could be told: the next run makes it and says so", true, 1, 1],
    ])("the whole business failed twice, %s", async (_what, untold, made, notices) => {
      add("t1");
      const down = new Error("connection lost");
      prisma.orderTemplate.findMany.mockRejectedValueOnce(down).mockRejectedValueOnce(down);
      if (untold) prisma.user.findMany.mockRejectedValueOnce(down);
      expect(await runAt(CHICAGO, at("06"))).toBe(0);
      expect(await runAt(CHICAGO, at("08"))).toBe(made);
      expect(sendToUser).toHaveBeenCalledTimes(notices);
    });

    it("the mark can't be read: the business counts as not done, its keys keep it to one order", async () => {
      add("t1");
      unreadable("done:", 2);
      expect(await runAt(CHICAGO, at("06"))).toBe(1);
      rows = [];
      expect(await runAt(CHICAGO, at("08"))).toBe(0);
      expect(told()).toEqual([]);
    });

    it.each(["done:", "t1:"])(
      "the key %s can't be written: a log line, never an error",
      async (start) => {
        add("t1", { items: [{ productId: "licensed", qty: 1, notes: null }] });
        const save = jest.spyOn(IdempotencyService.prototype, "saveOrThrow");
        const inner = save.getMockImplementation() as (...args: any[]) => Promise<void>;
        save.mockImplementation(async (...args: any[]) => {
          if (args[0].startsWith(start)) throw new Error("connection lost");
          return inner(...args);
        });
        const log = jest
          .spyOn((service as any).logger, "error")
          .mockImplementation(() => undefined);
        await runAt(CHICAGO, at("06"));
        expect(log).toHaveBeenCalledTimes(1);
        expect(told()).toEqual([expect.stringContaining("skipped 1 unlicensed")]);
        expect((service as any).pause).not.toHaveBeenCalled();
      },
    );

    it("a run without a tick neither reads nor writes a mark", async () => {
      add("t1", { daysOfWeek: [1, 2, 3, 4, 5, 6, 7] });
      prisma.tenant.findMany.mockResolvedValue([{ id: "test-tenant", config: null }]);
      await service.generateDailyOrders();
      expect(rows).toHaveLength(1);
      const read = jest.spyOn(IdempotencyService.prototype, "checkOrThrow");
      expect([...read.mock.calls.map(([key]) => key), ...keys.keys()].join()).not.toContain("done");
    });

    it("New York moves to Los Angeles time after its run: still one order", async () => {
      add("t1");
      expect(await runAt(NY, at("06"))).toBe(1);
      expect(await runAt(LA, at("08"))).toBe(0);
    });

    it("the mark speaks to a missed run only: marked, then at its own hour, its order is made", async () => {
      add("t1");
      expect(await runAt(NY, at("06"), "TRIAL")).toBe(0);
      expect(await runAt(LA, at("08"))).toBe(1); // active since, and in a later zone
    });

    it("a deleted business is not read for a mark", async () => {
      await runAt(NY, at("06"));
      const wheres = prisma.tenant.findMany.mock.calls.map(([args]: any) => args.where);
      expect(wheres).toContainEqual({ status: { not: "ACTIVE" }, deletedAt: null });
    });

    it("Los Angeles moves to New York time between the runs: made at the next one", async () => {
      add("t1");
      expect(await runAt(LA, at("06"))).toBe(0);
      expect(await runAt(NY, at("08"))).toBe(1);
    });
  });

  it("the cron's text names STANDING_RUN_HOURS and the catch-up hour, in UTC, under the unchanged job name", () => {
    const source = readFileSync(join(__dirname, "order-templates.service.ts"), "utf8");
    expect(STANDING_RUN_HOURS).toEqual([6, 8, 10]);
    expect(STANDING_CATCH_UP_HOUR).toBe(12);
    const hours = [...STANDING_RUN_HOURS, STANDING_CATCH_UP_HOUR].join(",");
    expect(source).toContain(
      `@LeaderCron("0 ${hours} * * *", "order-templates.generateDailyOrders", { timeZone: "UTC" })\n  async runDailyOrders()`,
    );
  });
});
