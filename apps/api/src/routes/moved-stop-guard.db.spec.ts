/**
 * W-1913 PR-B (TB3, TB4), real Postgres: a stop whose order was moved to another customer after delivery is never
 * reopened or completed again, by a driver or an operator (the server says so in plain words), and the run's cash and
 * the driver's settlement figures are identical before and after the move. Collected only by jest.db.config.js.
 * Throwaway `qa-w1913-*` tenants, acme data.
 */
import { describeDb, routeMoveDbHarness } from "../invoices/testing/route-move-world.db.spec";
import { STOP_MOVED_MESSAGE } from "./moved-stop-guard";

describeDb("W-1913 PR-B: a moved stop stays closed - real Postgres", () => {
  const { h, seed, deliver, finishRun, move } = routeMoveDbHarness("moved-stop-guard.db.spec.ts");

  const refused = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e: any) {
      return e?.getResponse?.()?.message ?? e?.message;
    }
    throw new Error("the call was not refused");
  };

  it("TB3: reopen, complete and complete-with-payment of a moved stop refuse as DRIVER and OPERATOR", async () => {
    const s = await seed("tb3");
    await deliver(s);
    await finishRun(s);
    await move(s);
    const stopId = s.rows[0].stopId;
    const audit = await h.prisma.auditLog.findMany({
      where: { tenantId: s.tenantId, action: "route-stop.customer-moved", entityId: stopId },
    });
    expect(audit).toHaveLength(1);

    for (const who of [s.driverJwt, s.operator]) {
      expect(await refused(s.ctx(() => h.routes.reopenStop(s.run.id, stopId, who)))).toBe(
        STOP_MOVED_MESSAGE,
      );
    }
    // Stop state forced open (the race the guard exists for): the writers still refuse under the stop lock.
    await h.prisma.routeRunStop.update({ where: { id: stopId }, data: { status: "IN_PROGRESS" } });
    await h.prisma.routeRun.update({ where: { id: s.run.id }, data: { status: "IN_PROGRESS" } });
    const dto = {
      deliveries: [{ orderItemId: s.rows[0].itemId, type: "DELIVERED", quantityDelivered: 6 }],
    } as never;
    for (const who of [s.driverJwt, s.operator]) {
      expect(await refused(s.ctx(() => h.routes.completeStop(s.run.id, stopId, dto, who)))).toBe(
        STOP_MOVED_MESSAGE,
      );
      expect(
        await refused(s.ctx(() => h.routes.completeWithPayment(s.run.id, stopId, dto, who))),
      ).toBe(STOP_MOVED_MESSAGE);
    }
    const order = await h.prisma.order.findUniqueOrThrow({ where: { id: s.rows[0].orderId } });
    expect(order.status).toBe("DELIVERED");
    expect(order.customerId).toBe(s.target.id);
  });

  it("TB4: run cash and the driver's settlement figures are identical before and after the move", async () => {
    const s = await seed("tb4", 2);
    await s.ctx(() =>
      h.routes.completeWithPayment(
        s.run.id,
        s.rows[0].stopId,
        {
          deliveries: [{ orderItemId: s.rows[0].itemId, type: "DELIVERED", quantityDelivered: 6 }],
          payment: { amount: 60, method: "CASH" },
        } as never,
        s.operator,
      ),
    );
    await deliver(s, 1);
    await finishRun(s);
    const figures = async () => {
      const run: any = await s.ctx(() => h.routes.findOneRun(s.run.id, s.operator));
      const mine: any = await s.ctx(() => h.routes.findMyRuns(s.driverJwt));
      return {
        collected: run.collectedPayments,
        mine: mine.data.map((r: any) => r.collectedPayments),
      };
    };
    const before = await figures();
    expect(before.collected).toMatchObject({ cashTotal: 60, count: 1 });
    await move(s, 1);
    expect(await figures()).toEqual(before);
    const order = await h.prisma.order.findUniqueOrThrow({ where: { id: s.rows[1].orderId } });
    expect({
      run: order.routeRunId,
      stop: order.routeRunStopId,
      customer: order.customerId,
    }).toEqual({
      run: s.run.id,
      stop: s.rows[1].stopId,
      customer: s.target.id,
    });
  });

  it("S3: getStopPod on a moved stop names who it moved from, when, by whom and why (read side, no stop write)", async () => {
    const s = await seed("s3");
    await deliver(s);
    await finishRun(s);
    const plain: any = await s.ctx(() => h.routes.getStopPod(s.run.id, s.rows[0].stopId, s.admin));
    expect(plain.movedFrom).toBeNull();
    await move(s, 0, { reason: "wrong account" });
    const pod: any = await s.ctx(() => h.routes.getStopPod(s.run.id, s.rows[0].stopId, s.admin));
    const from = await h.prisma.customer.findUniqueOrThrow({ where: { id: s.rows[0].customerId } });
    const admin = await h.prisma.user.findUniqueOrThrow({ where: { id: (s.admin as any).sub } });
    expect(pod.movedFrom).toEqual({
      customerId: s.rows[0].customerId,
      customerName: from.businessName,
      movedAt: expect.any(Date),
      movedBy: admin.username,
      reason: "wrong account",
    });
    // A driver reads the POD but is not told who it moved from or why.
    const asDriver: any = await s.ctx(() =>
      h.routes.getStopPod(s.run.id, s.rows[0].stopId, s.driverJwt),
    );
    expect(asDriver.movedFrom).toBeNull();
  });

  describe("S3: a stop moved more than once reads from its original customer", () => {
    const fromOf = async (s: any) => {
      const pod: any = await s.ctx(() => h.routes.getStopPod(s.run.id, s.rows[0].stopId, s.admin));
      return pod.movedFrom;
    };

    it("A to B to C reads Moved from A, with the latest move's reason", async () => {
      const s = await seed("s3abc");
      await deliver(s);
      await finishRun(s);
      await move(s, 0, { reason: "first" });
      await move(s, 0, { customerId: s.third.id, reason: "second" });
      const m = await fromOf(s);
      expect(m.customerId).toBe(s.rows[0].customerId);
      expect(m.reason).toBe("second");
    });

    it("A to B then Undo reads nothing: the stop is back with its original customer", async () => {
      const s = await seed("s3undo");
      await deliver(s);
      await finishRun(s);
      const out: any = await move(s);
      await move(s, 0, {
        customerId: s.rows[0].customerId,
        reason: undefined,
        undoOf: out.customerMoveId,
      });
      expect(await fromOf(s)).toBeNull();
    });

    it("A to B to A to B reads Moved from A", async () => {
      const s = await seed("s3abab");
      await deliver(s);
      await finishRun(s);
      await move(s, 0, { reason: "one" });
      await move(s, 0, { customerId: s.rows[0].customerId, reason: "two" });
      await move(s, 0, { reason: "three" });
      const m = await fromOf(s);
      expect(m.customerId).toBe(s.rows[0].customerId);
      expect(m.reason).toBe("three");
    });
  });
});
