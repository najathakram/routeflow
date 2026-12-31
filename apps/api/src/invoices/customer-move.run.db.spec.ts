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

  const reopen = (s: World) =>
    s.ctx(() => h.routes.reopenStop(s.run.id, s.rows[0].stopId, s.driverJwt));

  it("the whole finished stop went to b: it stays shut while it is b's; after Undo the driver reopens it and delivers again", async () => {
    const s = await seed("whole");
    await deliver(s);
    const moved = await move(s);
    await expect(reopen(s)).rejects.toMatchObject({ message: STOP_MOVED_MESSAGE });
    await undo(s, moved);
    await reopen(s);
    expect(await book(s)).toMatchObject({ status: "CONFIRMED", stop: s.rows[0].stopId });
    await deliver(s);
    expect(await book(s)).toMatchObject({
      customers: [s.rows[0].customerId],
      status: "DELIVERED",
      invoices: [60],
    });
  }, 60_000);

  it.each(["deleteRun", "deleteRoute"] as const)(
    "a planned run whose only order went to b holds no delivery: %s works",
    async (del) => {
      const s = await seed("plan");
      await h.prisma.routeRun.update({
        where: { id: s.run.id },
        data: { status: "SCHEDULED", startedAt: null },
      });
      await move(s);
      await s.ctx(() => h.routes[del](del === "deleteRun" ? s.run.id : s.run.routeId));
      expect(await h.prisma.routeRun.count({ where: { id: s.run.id } })).toBe(0);
      expect(await book(s)).toMatchObject({ customers: [s.target.id], status: "CONFIRMED" });
    },
    60_000,
  );

  it("a draft order leaves the run: it needs a new stop, even when b has one here", async () => {
    const s = await seed("draft");
    await h.prisma.order.update({ where: { id: s.rows[0].orderId }, data: { status: "DRAFT" } });
    await stopFor(s, s.target.id);
    const moved: any = await move(s);
    expect(moved.needsStop).toBe(true);
    expect(await book(s)).toMatchObject({ status: "DRAFT", run: null, stop: null });
    expect((await stop(s.rows[0].stopId)).status).toBe("SKIPPED");
  }, 60_000);

  it("a cancelled order left on the stop doesn't keep it on the driver's list", async () => {
    const s = await seed("dead", 1, 1);
    const { stopId, orderId } = s.rows[0];
    await h.prisma.order.updateMany({
      where: { routeRunStopId: stopId, id: { not: orderId } },
      data: { status: "CANCELLED" },
    });
    await move(s);
    expect((await stop(stopId)).status).toBe("SKIPPED");
  }, 60_000);

  /** Who decides: on a waiting stop the OTHER orders that aren't cancelled; on a finished one ANY other order. */
  const none: string[] = [];
  it.each(
    ["PENDING", "COMPLETED"].flatMap((at) =>
      ["live", "cancelled"].flatMap((mine) =>
        [none, ["live"], ["cancelled"], ["live", "cancelled"]].map(
          (others) => [at, mine, others] as const,
        ),
      ),
    ),
  )(
    "stop %s, a %s order moves, others there: %j",
    async (at, mine, others) => {
      const s = await seed("mix", 1, others.length);
      const { prisma } = h;
      const { stopId, orderId, customerId, invoiceId } = s.rows[0];
      const live = at === "PENDING" ? "OUT_FOR_DELIVERY" : "DELIVERED";
      const set = (id: string, what: string) =>
        prisma.order.update({
          where: { id },
          data: { status: (what === "live" ? live : "CANCELLED") as never },
        });
      const rest = await prisma.order.findMany({
        where: { routeRunStopId: stopId, id: { not: orderId } },
        orderBy: { id: "asc" },
      });
      await set(orderId, mine);
      for (const [i, what] of others.entries()) await set(rest[i].id, what);
      if (mine === "cancelled")
        await prisma.invoice.update({ where: { id: invoiceId }, data: { status: "VOID" } });
      await setStop(stopId, at);
      const left = () =>
        prisma.order.findMany({
          where: { id: { in: rest.map((o) => o.id) } },
          orderBy: { id: "asc" },
        });
      const [was, before, whole] = [await stop(stopId), await left(), await book(s)];

      if (at === "COMPLETED" && (mine === "cancelled" || others.length)) {
        const detail = mine === "cancelled" ? "ORDER_STATUS" : "STOP_SHARED";
        await expect(move(s)).rejects.toMatchObject({ response: { detail } });
        expect([await stop(stopId), await book(s)]).toEqual([was, whole]);
        return;
      }
      const moved = await move(s);
      const change = others.includes("live")
        ? {}
        : at === "PENDING"
          ? { status: "SKIPPED", skipReason: EMPTIED_BY_MOVE_SKIP_REASON }
          : { customerId: s.target.id };
      expect(await stop(stopId)).toEqual({ ...was, ...change });
      expect((await book(s)).stop).toBe(at === "PENDING" ? null : stopId);
      expect(await left()).toEqual(before);

      await undo(s, moved);
      expect((await book(s)).customers).toEqual([customerId]);
      if (mine === "live") expect([await stop(stopId), await book(s)]).toEqual([was, whole]);
      expect(await left()).toEqual(before);
    },
    60_000,
  );

  it("a driver's old page can't start a stop the office emptied: one sentence, nothing written; Undo still puts the order back", async () => {
    const s = await seed("old");
    const { stopId } = s.rows[0];
    const start = () =>
      s.ctx(() =>
        h.routes.updateStopStatus(s.run.id, stopId, { status: "IN_PROGRESS" }, s.driverJwt),
      );
    const [before, was] = [await book(s), await stop(stopId)];
    const moved = await move(s);
    const emptied = await stop(stopId);
    await expect(start()).rejects.toMatchObject({
      status: 409,
      message: "The office took the orders off this stop. Nothing to deliver here.",
    });
    expect(await stop(stopId)).toEqual(emptied);
    await undo(s, moved);
    expect([await book(s), await stop(stopId)]).toEqual([before, was]);
    await start();
    expect((await stop(stopId)).status).toBe("IN_PROGRESS");
  }, 60_000);

  it.each(["Completed at counter", EMPTIED_BY_MOVE_SKIP_REASON])(
    "an emptied stop (%s) an old page had already started can still be skipped",
    async (skipReason) => {
      const s = await seed("skip");
      const { stopId, orderId } = s.rows[0];
      await h.prisma.order.update({
        where: { id: orderId },
        data: { routeRunId: null, routeRunStopId: null },
      });
      await h.prisma.routeRunStop.update({
        where: { id: stopId },
        data: { status: "IN_PROGRESS", skipReason },
      });
      await s.ctx(() =>
        h.routes.updateStopStatus(s.run.id, stopId, { status: "SKIPPED" }, s.driverJwt),
      );
      expect((await stop(stopId)).status).toBe("SKIPPED");
    },
    60_000,
  );

  it("an emptied stop that has a live order again can be started", async () => {
    const s = await seed("again", 1, 1);
    const { stopId, orderId } = s.rows[0];
    const other = { routeRunStopId: stopId, id: { not: orderId } };
    await h.prisma.order.updateMany({ where: other, data: { status: "CANCELLED" } });
    await move(s);
    expect(await stop(stopId)).toMatchObject({ skipReason: EMPTIED_BY_MOVE_SKIP_REASON });
    await h.prisma.order.updateMany({ where: other, data: { status: "CONFIRMED" } });
    await s.ctx(() =>
      h.routes.updateStopStatus(s.run.id, stopId, { status: "IN_PROGRESS" }, s.driverJwt),
    );
    expect((await stop(stopId)).status).toBe("IN_PROGRESS");
  }, 60_000);

  it("a stop the office emptied and then opened again no longer says so", async () => {
    const s = await seed("open");
    await move(s);
    await reopen(s);
    expect(await stop(s.rows[0].stopId)).toMatchObject({ status: "PENDING", skipReason: null });
  }, 60_000);

  it("staff can't move an undelivered order that is on a stop: 403, nothing written", async () => {
    const s = await seed("staff");
    const before = await book(s);
    await expect(move(s, 0, {}, s.operator)).rejects.toMatchObject({
      status: 403,
      message: "Only an admin can move an order that is on a route.",
    });
    expect([await book(s), await history(s)]).toEqual([before, 0]);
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
    ["starts the stop", "OUT_FOR_DELIVERY", { reason: "ORDER_LINKED", message: AT_STOP }],
    ["finishes the stop", "DELIVERED", { code: "INVOICE_CHANGED_CONCURRENTLY" }],
    ["finishes the run", "CONFIRMED", { code: "INVOICE_CHANGED_CONCURRENTLY" }],
    ["run is cancelled", "CONFIRMED", { code: "INVOICE_CHANGED_CONCURRENTLY" }],
  ])(
    "the driver %s between the first check and the save: that wins, the customer stays",
    async (what, status, response) => {
      const s = await seed("race");
      const { stopId, orderId } = s.rows[0];
      if (what === "finishes the run") await setStop(stopId, "SKIPPED"); // a run ends with no stop waiting
      const run = (to: string) =>
        h.routes.updateRunStatus(s.run.id, { status: to } as never, s.admin);
      const first: Record<string, () => Promise<unknown>> = {
        "starts the stop": () =>
          h.routes.updateStopStatus(s.run.id, stopId, { status: "IN_PROGRESS" }, s.driverJwt),
        "finishes the stop": () => deliver(s),
        "finishes the run": () => run("COMPLETED"),
        "run is cancelled": () => run("CANCELLED"),
      };
      const [done, answer] = await queued(
        async (tx) => {
          await tx.$executeRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
          await tx.$executeRaw`SELECT id FROM "RouteRunStop" WHERE id = ${stopId} FOR UPDATE`;
        },
        () => s.ctx(first[what]),
        () => move(s),
      );
      expect(done).not.toBeInstanceOf(Error);
      expect(answer).toMatchObject({ response });
      expect(await book(s)).toMatchObject({ customers: [s.rows[0].customerId], status });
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
