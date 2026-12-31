/**
 * W-3620 PR 2, real Postgres: an order on a driver's run whose customer was wrong. One row is one state of the stop, the run
 * and the new customer's place on it; the real services move it, deliver it and undo it (6 x 10.00). The stop never gets the
 * moved-stop row unless it was finished: that row blocks a stop for good. Throwaway `qa-w1913-*` tenants, acme data.
 */
import { waitForBlockedSession } from "../common/testing/db-spec";
import { STOP_MOVED_MESSAGE } from "../routes/moved-stop-guard";
import { EMPTIED_BY_MOVE_SKIP_REASON } from "./customer-move-run";
import { InvoiceCustomerMove } from "./invoice-customer-move";
import { describeDb, routeMoveDbHarness } from "./testing/route-move-world.db.spec";

const AT_STOP = "The driver is at this stop now. Try again when they finish.";

describeDb("W-3620 PR 2: change the customer of an order on a run", () => {
  const { h, seed, deliver, finishRun, move } = routeMoveDbHarness("customer-move.run.db.spec.ts");
  type World = Awaited<ReturnType<typeof seed>>;
  const progress = jest.fn();

  beforeAll(() => {
    const m = h.mover as any;
    h.mover = new InvoiceCustomerMove(
      m.prisma,
      m.commissionEngine,
      m.sellingRestrictions,
      m.authority,
      m.authGuard,
      undefined,
      undefined,
      undefined,
      { emitRouteProgress: progress } as never,
    );
  });
  beforeEach(() => progress.mockClear());

  const stopFor = (s: World, customerId: string, status = "PENDING") =>
    h.prisma.routeRunStop.create({
      data: {
        routeRunId: s.run.id, routeStopId: s.rows[0].routeStopId, customerId, stopNumber: 9, status: status as never,
        tenantId: s.tenantId,
      }, // prettier-ignore
    });
  const stop = async (id: string) => {
    const { status, customerId, skipReason } = await h.prisma.routeRunStop.findUniqueOrThrow({
      where: { id },
    });
    return { status: status as string, customerId, skipReason };
  };
  const setStop = (id: string, status: string) =>
    h.prisma.routeRunStop.update({ where: { id }, data: { status: status as never } });
  /** The order, whose it is, its run and stop, and its invoices. */
  const book = async (s: World) => {
    const o = await h.prisma.order.findUniqueOrThrow({
      where: { id: s.rows[0].orderId },
      include: { invoices: true },
    });
    return {
      customers: [...new Set([o.customerId, ...o.invoices.map((i) => i.customerId)])],
      status: o.status as string,
      run: o.routeRunId,
      stop: o.routeRunStopId,
      invoices: o.invoices.map((i) => Number(i.total)),
    };
  };
  const history = (s: World) =>
    h.prisma.auditLog.count({
      where: { tenantId: s.tenantId, action: { in: ["invoice.customer-changed", "route-stop.customer-moved"] } },
    }); // prettier-ignore
  const deliverAt = (s: World, stopId: string) =>
    s.ctx(() =>
      h.routes.completeStop(
        s.run.id,
        stopId,
        { deliveries: [{ orderItemId: s.rows[0].itemId, type: "DELIVERED", quantityDelivered: 6 }] } as never,
        s.operator,
      ),
    ); // prettier-ignore
  const undo = (s: World, moved: any) =>
    move(s, 0, {
      customerId: s.rows[0].customerId,
      undoOf: moved.customerMoveId,
      reason: undefined,
    });
  const announced = () => progress.mock.calls.map((c) => c[2]);

  it.each(["SCHEDULED", "IN_PROGRESS"])(
    "%s run, b has a waiting stop: the order goes there, a's empty stop comes off, and it is delivered and billed to b",
    async (status) => {
      const s = await seed("own");
      await h.prisma.routeRun.update({
        where: { id: s.run.id },
        data: { status: status as never },
      });
      const mine = await stopFor(s, s.target.id);
      const moved: any = await move(s);
      expect(moved.needsStop).toBe(false);
      expect(await book(s)).toEqual({
        customers: [s.target.id],
        status: "OUT_FOR_DELIVERY",
        run: s.run.id,
        stop: mine.id,
        invoices: [60],
      });
      expect(await stop(s.rows[0].stopId)).toEqual({
        status: "SKIPPED",
        customerId: s.rows[0].customerId,
        skipReason: EMPTIED_BY_MOVE_SKIP_REASON,
      });
      expect(announced()).toEqual([{ runId: s.run.id }]);
      expect(await history(s)).toBe(1); // no moved-stop row: b's stop can still be finished
      await h.prisma.routeRun.update({ where: { id: s.run.id }, data: { status: "IN_PROGRESS" } });
      await deliverAt(s, mine.id);
      expect(await book(s)).toMatchObject({
        customers: [s.target.id],
        status: "DELIVERED",
        invoices: [60],
      });
      expect((await stop(mine.id)).status).toBe("COMPLETED");
    },
    60_000,
  );

  it.each([[null], ["IN_PROGRESS"], ["COMPLETED"], ["SKIPPED"]])(
    "b's stop on this run is %s: the order comes off the run and needs a new stop",
    async (theirs) => {
      const s = await seed("none");
      if (theirs) await stopFor(s, s.target.id, theirs);
      const moved: any = await move(s);
      expect(moved.needsStop).toBe(true);
      expect(await book(s)).toEqual({
        customers: [s.target.id],
        status: "CONFIRMED",
        run: null,
        stop: null,
        invoices: [60],
      });
      expect((await stop(s.rows[0].stopId)).status).toBe("SKIPPED");
      expect(announced()).toEqual([{ runId: s.run.id }]);
    },
    60_000,
  );

  it("a's stop has another order: it stays, waiting, for that one", async () => {
    const s = await seed("shared", 1, 1);
    await move(s);
    expect(await stop(s.rows[0].stopId)).toMatchObject({ status: "PENDING", skipReason: null });
    expect(
      await h.prisma.order.count({ where: { routeRunStopId: s.rows[0].stopId, status: "OUT_FOR_DELIVERY" } }),
    ).toBe(1); // prettier-ignore
  }, 60_000);

  it("the driver skipped a's stop: the order leaves it, and the driver's own skip stays as it was", async () => {
    const s = await seed("skipped");
    const { stopId } = s.rows[0];
    await h.prisma.routeRunStop.update({
      where: { id: stopId },
      data: { status: "SKIPPED", skipReason: "closed" },
    });
    await move(s);
    expect(await stop(stopId)).toMatchObject({ status: "SKIPPED", skipReason: "closed" });
    expect((await book(s)).stop).toBeNull();
  }, 60_000);

  it("on a run with no stop (a driver's own order): it goes to b's waiting stop", async () => {
    const s = await seed("bare");
    await h.prisma.order.update({
      where: { id: s.rows[0].orderId },
      data: { routeRunStopId: null },
    });
    const mine = await stopFor(s, s.target.id);
    await move(s);
    expect(await book(s)).toMatchObject({ customers: [s.target.id], stop: mine.id });
  }, 60_000);

  it("the driver is at the stop: refused with that sentence, nothing written, and moved once they finish", async () => {
    const s = await seed("there");
    await setStop(s.rows[0].stopId, "IN_PROGRESS");
    const before = await book(s);
    await expect(move(s)).rejects.toMatchObject({
      response: { reason: "ORDER_LINKED", detail: "ORDER_STATUS", atStop: true, message: AT_STOP },
    });
    expect([await book(s), await history(s), announced()]).toEqual([before, 0, []]);

    await deliver(s);
    const moved: any = await move(s); // the run is still under way
    expect(moved.needsStop).toBe(false);
    expect(await book(s)).toEqual({ ...before, customers: [s.target.id], status: "DELIVERED" });
    expect(await stop(s.rows[0].stopId)).toMatchObject({
      status: "COMPLETED",
      customerId: s.target.id,
    });
    expect(await history(s)).toBe(2);
    await undo(s, moved);
    expect((await stop(s.rows[0].stopId)).customerId).toBe(s.rows[0].customerId);
  }, 60_000);

  it.each([[true], [false]])(
    "Undo at once (b has a stop: %s): back on a's stop, both stops as they were, and delivered to a",
    async (has) => {
      const s = await seed("undo");
      const mine = has ? await stopFor(s, s.target.id) : null;
      const before = await book(s);
      const was = await stop(s.rows[0].stopId);
      const back: any = await undo(s, await move(s));
      expect(back.needsStop).toBe(false);
      expect(await book(s)).toEqual(before);
      expect(await stop(s.rows[0].stopId)).toEqual(was);
      if (mine) expect((await stop(mine.id)).status).toBe("PENDING");
      await deliver(s);
      expect(await book(s)).toMatchObject({ customers: before.customers, status: "DELIVERED" });
    },
    60_000,
  );

  it("a finished stop with two orders: one goes to b with its invoice and delivery, the stop stays as captured, and Undo", async () => {
    const s = await seed("two", 1, 1);
    const { orderId, stopId, customerId, invoiceId } = s.rows[0];
    const { prisma } = h;
    const items = await prisma.orderItem.findMany({ where: { order: { routeRunStopId: stopId } } });
    const deliveries = items.map((i) => ({
      orderItemId: i.id,
      type: "DELIVERED",
      quantityDelivered: 6,
    }));
    await s.ctx(() => h.routes.completeStop(s.run.id, stopId, { deliveries } as never, s.operator));
    const other = items.find((i) => i.orderId !== orderId)!.orderId!;
    const batch = await prisma.deliveryBatch.create({
      data: {
        tenantId: s.tenantId,
        customerId,
        routeRunStopId: stopId,
        notes: "left at the back door",
      },
    });
    await prisma.invoice.updateMany({
      where: { orderId: { in: [orderId, other] } },
      data: { deliveryBatchId: batch.id },
    });
    await prisma.deliveryMutation.updateMany({
      where: { orderId: { in: [orderId, other] } },
      data: { deliveryBatchId: batch.id },
    });
    await prisma.routeRunStop.update({
      where: { id: stopId },
      data: { signatureUrl: "sig-key", podPhotoUrls: ["pod-key"] },
    });
    /** All that must not change, whoever the order belongs to. */
    const kept = async () => ({
      stop: await prisma.routeRunStop.findUniqueOrThrow({ where: { id: stopId } }),
      batch: await prisma.deliveryBatch.findUniqueOrThrow({ where: { id: batch.id } }),
      other: await prisma.order.findUniqueOrThrow({
        where: { id: other },
        include: { invoices: true },
      }),
      stock: await prisma.stockMovement.count({ where: { tenantId: s.tenantId } }),
    });
    /** Whose the invoice's and the delivery's batches are, and what was handed over. */
    const mine = async () => {
      const i = await prisma.invoice.findUniqueOrThrow({
        where: { id: invoiceId },
        include: { deliveryBatch: true },
      });
      const d = await prisma.deliveryMutation.findMany({ where: { orderId } });
      expect(d.map((x) => x.deliveryBatchId)).toEqual(d.map(() => i.deliveryBatchId));
      const { customerId: whose, notes, routeRunStopId } = i.deliveryBatch!;
      return { whose, notes, routeRunStopId, delivered: d.map((x) => Number(x.quantityDelivered)) };
    };
    const [before, was, facts] = [await kept(), await book(s), await mine()];

    const moved: any = await move(s);
    expect(moved.needsStop).toBe(false);
    expect(await book(s)).toEqual({ ...was, customers: [s.target.id] });
    expect(await mine()).toEqual({ ...facts, whose: s.target.id });
    expect(await kept()).toEqual(before);
    const reopen = () => s.ctx(() => h.routes.reopenStop(s.run.id, stopId, s.admin));
    await expect(reopen()).rejects.toMatchObject({ message: STOP_MOVED_MESSAGE });

    await undo(s, moved);
    expect([await book(s), await mine(), await kept()]).toEqual([was, facts, before]);
    await reopen(); // nothing of the move is left on the stop
    expect((await stop(stopId)).status).not.toBe("COMPLETED");
  }, 60_000);

  it("Undo after the run is over: the order is a's again and needs a new stop", async () => {
    const s = await seed("late");
    const moved = await move(s);
    await finishRun(s);
    const back: any = await undo(s, moved);
    expect(back.needsStop).toBe(true);
    expect(await book(s)).toMatchObject({ customers: [s.rows[0].customerId], run: null });
    expect((await stop(s.rows[0].stopId)).status).toBe("SKIPPED");
  }, 60_000);

  /** `first` runs while the row is held, `second` queues behind it; both are answered after the release. */
  async function queued(
    hold: (tx: any) => Promise<unknown>,
    ...jobs: Array<() => Promise<unknown>>
  ) {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const holder = h.prisma.$transaction(
      async (tx: any) => {
        await hold(tx);
        held();
        await gate;
      },
      { timeout: 20_000 },
    );
    await holding;
    const answers: Array<Promise<unknown>> = [];
    for (const job of jobs) {
      answers.push(job().catch((e: unknown) => e));
      await waitForBlockedSession(h.prisma as never);
      await new Promise((r) => setTimeout(r, 700)); // the next one queues behind this one
    }
    release();
    await holder;
    return Promise.all(answers);
  }

  it.each([
    ["starts", { status: "IN_PROGRESS" }, null, { reason: "ORDER_LINKED", message: AT_STOP }],
    ["finishes", { status: "COMPLETED" }, "DELIVERED", { code: "INVOICE_CHANGED_CONCURRENTLY" }],
  ])(
    "the driver %s the stop after the first check: they win, nothing is written",
    async (_l, data, order, response) => {
      const s = await seed("race");
      const before = await book(s);
      const [answer] = await queued(async (tx) => {
      if (order)
        await tx.order.update({ where: { id: s.rows[0].orderId }, data: { status: order } });
      await tx.routeRunStop.update({ where: { id: s.rows[0].stopId }, data });
    }, () => move(s)); // prettier-ignore
      expect(answer).toMatchObject({ response });
      expect(await book(s)).toEqual({ ...before, status: order ?? before.status });
      expect(await history(s)).toBe(0);
    },
    60_000,
  );

  it("the driver closes a's stop just after the order left it: refused, and b's order isn't delivered to a", async () => {
    const s = await seed("stale", 1, 1); // the other order keeps the stop open, so only the list of orders can tell
    const items = await h.prisma.orderItem.findMany({
      where: { order: { routeRunStopId: s.rows[0].stopId } },
    });
    const deliveries = items.map((i) => ({
      orderItemId: i.id,
      type: "DELIVERED",
      quantityDelivered: 6,
    }));
    const close = () =>
      h.routes.completeStop(s.run.id, s.rows[0].stopId, { deliveries } as never, s.operator);
    const [moved, closed] = await queued(
      (tx) => tx.$executeRaw`SELECT id FROM "Order" WHERE id = ${s.rows[0].orderId} FOR UPDATE`,
      () => move(s),
      () => s.ctx(close),
    );
    expect(moved).toMatchObject({ needsStop: true });
    expect(closed).toMatchObject({ response: { code: "ORDER_RUN_LINK_CHANGED" } });
    expect(await book(s)).toMatchObject({ customers: [s.target.id], status: "CONFIRMED" });
  }, 60_000);

  it("the driver closes b's stop just as the order lands on it: refused once, and the next try delivers it", async () => {
    const s = await seed("land");
    const mine = await stopFor(s, s.target.id);
    const [moved, closed] = await queued(
      (tx) => tx.$executeRaw`SELECT id FROM "RouteRunStop" WHERE id = ${mine.id} FOR UPDATE`,
      () => move(s),
      () => s.ctx(() => h.routes.completeStop(s.run.id, mine.id, {} as never, s.operator)),
    );
    expect(moved).toMatchObject({ needsStop: false });
    expect(closed).toMatchObject({ response: { code: "ORDER_RUN_LINK_CHANGED" } });
    await deliverAt(s, mine.id);
    expect(await book(s)).toMatchObject({ customers: [s.target.id], status: "DELIVERED" });
  }, 60_000);
});
