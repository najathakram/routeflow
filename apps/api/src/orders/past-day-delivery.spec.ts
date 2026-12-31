import { buildOrdersService, operatorPayload } from "./testing/orders-service-harness";
import { OrdersController } from "./orders.controller";
import { wayBack } from "./back-to-delivered";

/**
 * W-3828: a parcel the carrier delivered on an earlier day is recorded on that day and the customer hears nothing; without a
 * day the same press is today's "Mark delivered". A reopened order whose lines were all replaced is offered its way back too.
 * Every row goes through the controller's own status route. The books (stock, invoice) are in back-to-delivered.db.spec.ts.
 */
const NOW = new Date("2026-12-30T03:30:00.000Z"); // still 29 December in Chicago
const at = (day: string) => new Date(`${day}T00:00:00.000Z`);
const SHIPPED = new Date("2026-12-02T04:30:00.000Z"); // 1 December in Chicago
const CREATED = new Date("2026-11-20T15:00:00.000Z");

const CORRECTED = new Date("2026-12-10T15:00:00.000Z"); // the day the delivered line was taken off

type Row = Record<string, unknown>;
const parcel = (more: Row = {}): Row => ({
  ...{ id: "ord-1", customerId: "cust-1", orderNumber: "ORD-1", tenantId: "t-1", total: 100 },
  ...{ status: "OUT_FOR_DELIVERY", fulfillPath: "SHIP", routeRunId: null, routeRunStopId: null },
  ...{ createdAt: CREATED, shippedAt: SHIPPED, orderDate: null, deliveredAt: null, notes: null },
  ...more,
});

async function setUp(
  order: Row,
  zone = "America/Chicago",
  lines: Row[] = [],
  evidence: Row[] = [],
  corrections: Row[] = [],
) {
  const h = await buildOrdersService();
  const p = h.prisma as any;
  let row = order;
  p.order.findUnique.mockImplementation(async () => row);
  p.order.findFirst.mockImplementation(async () => row);
  p.order.update.mockImplementation(async ({ data }: any) => (row = { ...row, ...data }));
  p.tenantConfig.findUnique.mockResolvedValue({ timezone: zone });
  p.orderItem.findMany.mockImplementation(async ({ where }: any) =>
    lines.filter((l) => !where?.status?.not || l.status !== where.status.not),
  );
  p.deliveryMutation.findMany.mockResolvedValue(evidence);
  p.auditLog.findMany.mockResolvedValue(
    corrections.map((meta) => ({ meta, createdAt: CORRECTED })),
  );
  const s = h.service as any;
  jest.spyOn(s, "creditGate").mockResolvedValue(undefined);
  const door = Object.assign(Object.create(OrdersController.prototype), { ordersService: s });
  const press = async (body: Row, role = "OPERATOR") => {
    const answer = await door
      .changeStatus("ord-1", { status: "DELIVERED", ...body }, { ...operatorPayload, role })
      .catch((e: any) => e);
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); // the messages are fire-and-forget
    return answer;
  };
  const state = () => ({
    status: row.status,
    day: (row.deliveredAt as Date | null)?.toISOString() ?? null,
    push: h.sideEffects.notifications.sendToCustomer.mock.calls.length,
    mail: h.sideEffects.messaging.notifyEvent.mock.calls.length,
    bell: s.gateway.emitOrderStatusChanged.mock.calls.filter(([, e]: any) => !e.silent).length,
  });
  const offer = async () => (await wayBack(p, row as never))?.view ?? null;
  return { press, state, offer, s, p };
}

beforeEach(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: ["nextTick", "setImmediate", "queueMicrotask", "setTimeout"],
  });
});
afterEach(() => jest.useRealTimers());

const quiet = (day: string) => ({
  ...{ status: "DELIVERED", day: at(day).toISOString(), push: 0, mail: 0, bell: 0 },
});
const told = (day: Date) => ({
  ...{ status: "DELIVERED", day: day.toISOString(), push: 1, mail: 1, bell: 1 },
});
const untouched = { status: "OUT_FOR_DELIVERY", day: null, push: 0, mail: 0, bell: 0 };
const on = (deliveredOn?: string) => ({ backToDelivered: true, deliveredOn });
const ORDERED = { orderDate: at("2026-11-25") };

describe("W-3828: a parcel delivered on an earlier day", () => {
  it.each<[string, Row, Row, object]>([
    ["no day sent: today, and the customer is told", {}, {}, told(NOW)],
    ["no day sent, order date: that date, told", ORDERED, {}, told(at("2026-11-25"))],
    ["a picked day", {}, on("2026-12-05"), quiet("2026-12-05")],
    ["a picked day beats the order date", ORDERED, on("2026-12-05"), quiet("2026-12-05")],
    ["the shipped day, in the business's zone", {}, on("2026-12-01"), quiet("2026-12-01")],
    ["the day before it shipped: the shipped day", {}, on("2026-11-30"), quiet("2026-12-01")],
    [
      "the same instant in UTC shipped a day later",
      { zone: "UTC" },
      on("2026-12-01"),
      quiet("2026-12-02"),
    ],
    [
      "shipped day unknown: the created day",
      { shippedAt: null },
      on("2026-11-01"),
      quiet("2026-11-20"),
    ],
    ["today", {}, on("2026-12-29"), quiet("2026-12-29")],
    ["tomorrow, already today in UTC: today", {}, on("2026-12-30"), quiet("2026-12-29")],
    ["the future: today", {}, on("2099-01-01"), quiet("2026-12-29")],
    ["the flag with no day: refused as before", {}, on(), untouched],
    ["shipped today: no earlier day", { shippedAt: NOW }, on("2026-12-05"), untouched],
    ["not a carrier order", { fulfillPath: "ROUTE" }, on("2026-12-05"), untouched],
    ["a pickup", { fulfillPath: "PICKUP" }, on("2026-12-05"), untouched],
    ["on a route stop", { routeRunStopId: "s1" }, on("2026-12-05"), untouched],
  ])("%s", async (_name, { zone, ...order }, body, expected) => {
    const t = await setUp(parcel(order), zone as string);
    await t.press(body);
    expect(t.state()).toEqual(expected);
  });

  it.each(["OPERATOR", "TENANT_ADMIN"])(
    "%s: twice is one change, the second is quiet",
    async (r) => {
      const t = await setUp(parcel());
      await t.press(on("2026-12-05"), r);
      const again = await t.press(on("2026-12-09"), r);
      expect(again).toMatchObject({ status: "DELIVERED" });
      expect(t.state()).toEqual(quiet("2026-12-05"));
      expect(t.s.gateway.emitOrderStatusChanged).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["CUSTOMER", "DRIVER"])("%s: refused, nothing changes", async (role) => {
    const t = await setUp(parcel());
    await t.press(on("2026-12-05"), role);
    expect(t.state()).toEqual(untouched);
  });

  it("the page is offered the two ends and no day of its own", async () => {
    const t = await setUp(parcel());
    expect(await t.offer()).toEqual({
      ...{ day: "", basis: "shipped", min: "2026-12-01", max: "2026-12-29" },
    });
  });
});

describe("W-3828: a reopened order with no record, its lines replaced", () => {
  const line = (id: string, status: string, qty: number, deliveredQty: number) => ({
    ...{ id, status, qty, deliveredQty },
  });
  const struck = line("old", "CANCELLED", 0, 0); // a take-off leaves qty 0 and a delivered count of 0
  const fresh = line("new", "PENDING", 10, 0);
  const row = (orderItemId: string, type: string, quantityDelivered: number) => ({
    ...{ orderItemId, type, quantityDelivered, note: null, qty: null },
  });
  /** What the order's history says of one corrected line (writeCorrectionAudit). */
  const fixed = (before: number, after: number, more: Row = {}): Row => ({
    ...{ taken_off: true, deliveredQty: { before, after }, evidenceRows: [], ...more },
  });
  const counted = { evidenceRows: [{ id: "m-1", before: 4, after: 0 }] };
  const kept = { taken_off: false };
  it.each<[string, Row[], Row[], Row[], boolean]>([
    [
      "every line taken off, one was delivered",
      [struck, fresh],
      [],
      [fixed(0, 0), fixed(10, 0)],
      true,
    ],
    ["a count lowered to 0, the line typed up again", [fresh], [], [fixed(10, 0, kept)], true],
    ["nothing in the history", [struck, fresh], [], [], false],
    ["a line taken off that was never delivered", [struck, fresh], [], [fixed(0, 0)], false],
    [
      "a part delivery: its count was on record",
      [struck, fresh],
      [],
      [fixed(4, 0, counted)],
      false,
    ],
    [
      "one line with a count on record, one without",
      [struck, fresh],
      [],
      [fixed(10, 0), fixed(4, 0, counted)],
      false,
    ],
    [
      "only a price or a part of the count corrected",
      [struck, fresh],
      [],
      [fixed(10, 10, kept), fixed(10, 4, kept)],
      false,
    ],
    [
      "staff said the goods never left",
      [fresh],
      [],
      [fixed(10, 0, { ...kept, stampedAnswer: "NEVER_LEFT" })],
      false,
    ],
    ["nothing left on the order", [struck], [], [fixed(10, 0)], false],
    ["a line that is left was delivered in full", [line("a", "PENDING", 5, 5)], [], [], true],
    [
      "a line that is left was part delivered: the taken-off one adds nothing",
      [struck, line("a", "PENDING", 5, 2)],
      [row("a", "PARTIAL", 2)],
      [fixed(10, 0)],
      false,
    ],
  ])("%s", async (_name, lines, evidence, corrections, offered) => {
    const order = parcel({ status: "CONFIRMED", fulfillPath: "ROUTE", ...ORDERED });
    const t = await setUp(order, undefined, lines, evidence, corrections);
    expect((await t.offer())?.day ?? null).toBe(offered ? "2026-11-25" : null);
    const live = lines.filter((l) => l.status !== "CANCELLED");
    const reads = live.length > 0 && live.every((l) => l.deliveredQty === 0) ? 1 : 0;
    expect(t.p.auditLog.findMany).toHaveBeenCalledTimes(reads); // read only when no line that is left was delivered
    await t.press(on("2026-12-05"));
    expect(t.state()).toEqual(
      offered ? quiet("2026-12-05") : { ...untouched, status: "CONFIRMED" },
    );
  });

  it.each([
    ["the day before the line was taken off", "2026-12-09T15:00:00.000Z", true],
    ["the day after: the goods came back", "2026-12-11T15:00:00.000Z", false],
  ])("refused at the door %s", async (_name, at, offered) => {
    const order = parcel({ status: "CONFIRMED", fulfillPath: "ROUTE" });
    const t = await setUp(order, undefined, [struck, fresh], [], [fixed(10, 0)]);
    t.p.deliveryMutation.count.mockImplementation(async ({ where }: any) =>
      where.type === "REFUSED" && new Date(at) >= where.createdAt.gte ? 1 : 0,
    );
    expect(!!(await t.offer())).toBe(offered);
  });

  it("a cancel after the history was written: starts afresh, the history is not read", async () => {
    const order = parcel({ status: "CONFIRMED", fulfillPath: "PICKUP" });
    const t = await setUp(order, undefined, [struck, fresh], [], [fixed(10, 0)]);
    t.p.auditLog.findFirst.mockResolvedValue({ action: "order.cancelled", createdAt: NOW });
    expect(await t.offer()).toBeNull();
    expect(t.p.auditLog.findMany).not.toHaveBeenCalled();
  });
});
