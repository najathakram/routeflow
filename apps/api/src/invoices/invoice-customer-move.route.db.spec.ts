/**
 * W-1913 PR-B (TB1, TB2, TB5), real Postgres: a DELIVERED route order on a COMPLETED stop of a COMPLETED run moves to
 * another customer with its invoice; the stop link follows, everything captured at the door stays as captured, and the
 * recurring RouteStop is never written. Collected only by jest.db.config.js. Throwaway `qa-w1913-*` tenants, acme data.
 */
import { readAuditHistory } from "../audit/audit-history-query";
import { describeDb, routeMoveDbHarness } from "./testing/route-move-world.db.spec";

const ROAD = "This order is still on the road. Move it after it's delivered.";
const AT_STOP = "The driver is at this stop now. Try again when they finish.";

describeDb("W-1913 PR-B: move a delivered route order - real Postgres", () => {
  const { h, seed, deliver, finishRun, move } = routeMoveDbHarness(
    "invoice-customer-move.route.db.spec.ts",
  );

  it("TB1: a DELIVERED order on a COMPLETED stop and run moves; the stop and the order follow", async () => {
    const s = await seed("tb1");
    await deliver(s);
    await finishRun(s);
    const out: any = await move(s);
    expect(out.customerId).toBe(s.target.id);
    const order = await h.prisma.order.findUniqueOrThrow({ where: { id: s.rows[0].orderId } });
    expect(order.customerId).toBe(s.target.id);
    expect(order.routeRunStopId).toBe(s.rows[0].stopId);
    const stop = await h.prisma.routeRunStop.findUniqueOrThrow({ where: { id: s.rows[0].stopId } });
    expect(stop.customerId).toBe(s.target.id);
    expect(stop.status).toBe("COMPLETED");
  });

  it.each([
    [
      "PARTIALLY_DELIVERED, the driver is at the stop again",
      "PARTIALLY_DELIVERED",
      "IN_PROGRESS",
      "IN_PROGRESS",
      { atStop: true, message: AT_STOP },
    ],
    [
      "DELIVERED, its stop still waiting",
      "DELIVERED",
      "PENDING",
      "IN_PROGRESS",
      { onRoad: true, message: ROAD },
    ],
    [
      "a stop still IN_PROGRESS",
      "DELIVERED",
      "IN_PROGRESS",
      "COMPLETED",
      { atStop: true, message: AT_STOP },
    ],
  ])("TB1: %s refuses with its sentence and writes nothing", async (_l, os, ss, rs, said) => {
    const s = await seed("tb1r");
    await h.prisma.order.update({
      where: { id: s.rows[0].orderId },
      data: { status: os as never },
    });
    await h.prisma.routeRunStop.update({
      where: { id: s.rows[0].stopId },
      data: { status: ss as never },
    });
    await h.prisma.routeRun.update({ where: { id: s.run.id }, data: { status: rs as never } });
    const before = await h.prisma.order.findUniqueOrThrow({ where: { id: s.rows[0].orderId } });
    await expect(move(s)).rejects.toMatchObject({
      response: { reason: "ORDER_LINKED", ...said },
    });
    const after = await h.prisma.order.findUniqueOrThrow({ where: { id: s.rows[0].orderId } });
    expect(after.customerId).toBe(before.customerId);
    const stop = await h.prisma.routeRunStop.findUniqueOrThrow({ where: { id: s.rows[0].stopId } });
    expect(stop.customerId).toBe(s.rows[0].customerId);
  });

  it("TB2: a stop with another order refuses STOP_SHARED; a sole-order stop leaves address, POD and RouteStop alone", async () => {
    const shared = await seed("tb2s", 1, 1);
    await h.prisma.order.updateMany({
      where: { routeRunStopId: shared.rows[0].stopId },
      data: { status: "DELIVERED" },
    });
    await h.prisma.routeRunStop.update({
      where: { id: shared.rows[0].stopId },
      data: { status: "COMPLETED" },
    });
    await finishRun(shared);
    await expect(move(shared)).rejects.toMatchObject({
      response: { reason: "ORDER_LINKED", detail: "STOP_SHARED" },
    });
    expect(
      (await h.prisma.routeRunStop.findUniqueOrThrow({ where: { id: shared.rows[0].stopId } }))
        .customerId,
    ).toBe(shared.rows[0].customerId);

    const s = await seed("tb2");
    await deliver(s);
    await finishRun(s);
    const addr = await h.prisma.customerAddress.create({
      data: {
        customerId: s.rows[0].customerId,
        line1: "1 Acme Way",
        city: "Acmeville",
        state: "NY",
        zip: "10001",
        tenantId: s.tenantId,
      },
    });
    const evidence = {
      customerAddressId: addr.id,
      signatureUrl: "sig-key",
      podPhotoUrls: ["pod-key"],
      podHistory: [{ archivedAt: "2026-01-01T00:00:00.000Z", reason: "x" }],
      ageVerified: true,
      identityVerified: true,
      identityType: "DRIVERS_LICENSE",
    };
    await h.prisma.routeRunStop.update({ where: { id: s.rows[0].stopId }, data: evidence });
    const read = async () => {
      const st = await h.prisma.routeRunStop.findUniqueOrThrow({ where: { id: s.rows[0].stopId } });
      const rs = await h.prisma.routeStop.findUniqueOrThrow({
        where: { id: s.rows[0].routeStopId },
      });
      const { customerId: _c, updatedAt: _u, ...stopRest } = st;
      return { stopRest, rs };
    };
    const before = await read();
    await move(s);
    expect(await read()).toEqual(before);
  });

  it("TB5: an unfiled month moves and the report buyer (the invoice's customer) is the new one; a filed month refuses", async () => {
    for (const filed of [false, true]) {
      const s = await seed(`tb5${filed}`);
      await deliver(s);
      await finishRun(s);
      const { prisma } = h;
      const cat = await prisma.trackedCategory.create({
        data: { tenantId: s.tenantId, name: `tracked w1913 ${s.tenantId}` },
      });
      const item = await prisma.invoiceItem.findFirstOrThrow({
        where: { invoiceId: s.rows[0].invoiceId },
      });
      await prisma.invoiceItem.update({
        where: { id: item.id },
        data: { trackedCategoryId: cat.id },
      });
      await prisma.regulatedSalesLedger.create({
        data: {
          tenantId: s.tenantId,
          trackedCategoryId: cat.id,
          entryType: "SALE",
          invoiceId: s.rows[0].invoiceId,
          invoiceItemId: item.id,
          qty: 6,
          netSales: 60,
          soldAt: new Date("2031-02-10T12:00:00Z"),
          periodBucket: "2031-02",
        },
      });
      if (filed)
        await prisma.regulatedFiling.create({
          data: {
            tenantId: s.tenantId,
            trackedCategoryId: cat.id,
            reportTemplate: "GENERIC",
            periodKey: "2031-02",
            periodStart: new Date("2031-02-01T00:00:00Z"),
            periodEnd: new Date("2031-03-01T00:00:00Z"),
            status: "GENERATED",
            rows: [],
          },
        });
      if (filed) {
        await expect(move(s)).rejects.toMatchObject({ response: { reason: "FILED_PERIOD" } });
      } else {
        await move(s);
        const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.rows[0].invoiceId } });
        expect(inv.customerId).toBe(s.target.id);
        // The regulated report reads its buyer live from the invoice's customer (buildTxReportForRange).
        const sale = await prisma.regulatedSalesLedger.findFirstOrThrow({
          where: { tenantId: s.tenantId, invoiceId: s.rows[0].invoiceId },
        });
        const reported = await prisma.invoice.findUniqueOrThrow({
          where: { id: sale.invoiceId! },
          select: { customerId: true },
        });
        expect(reported.customerId).toBe(s.target.id);
        expect(Number(sale.qty)).toBe(6);
      }
    }
  });

  it("Undo: a move then its exact Undo with no typed reason is accepted; the stop is back and the reason is recorded", async () => {
    const s = await seed("undo");
    await deliver(s);
    await finishRun(s);
    const out: any = await move(s);
    const first = await h.prisma.auditLog.findFirstOrThrow({
      where: {
        entityType: "invoice",
        entityId: s.rows[0].invoiceId,
        action: "invoice.customer-changed",
      },
      orderBy: { createdAt: "asc" },
    });
    expect(out.customerMoveId).toBe(first.id);
    const back: any = await move(s, 0, {
      customerId: s.rows[0].customerId,
      reason: undefined,
      undoOf: first.id,
    });
    expect(back.customerId).toBe(s.rows[0].customerId);
    const stop = await h.prisma.routeRunStop.findUniqueOrThrow({ where: { id: s.rows[0].stopId } });
    expect(stop.customerId).toBe(s.rows[0].customerId);
    const order = await h.prisma.order.findUniqueOrThrow({ where: { id: s.rows[0].orderId } });
    expect(order.customerId).toBe(s.rows[0].customerId);
    const rows = await h.prisma.auditLog.findMany({
      where: { entityId: { in: [s.rows[0].invoiceId, s.rows[0].stopId] } },
    });
    const undone = rows.filter((r) => (r.meta as any)?.reason === "Undo of the earlier move");
    expect(undone.map((r) => r.action).sort()).toEqual([
      "invoice.customer-changed",
      "route-stop.customer-moved",
    ]);
    // The link to the undone move is in the audit meta, never in the words History shows.
    for (const r of undone) expect((r.meta as any).extra.undoOf).toBe(first.id);
    const history = await readAuditHistory(h.prisma, {
      tenantId: s.tenantId,
      tenantContext: null,
      costVisible: true,
      entity: { type: "invoice", id: s.rows[0].invoiceId },
    });
    const line = history.entries.find((e) => e.reason === "Undo of the earlier move");
    expect(line).toBeDefined();
    expect(JSON.stringify([line!.reason, line!.label])).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  it("W-3911: a routed order moves with no reason; the stop follows and stores none", async () => {
    const s = await seed("noreason");
    await deliver(s);
    await finishRun(s);
    await move(s, 0, { reason: undefined });
    const stop = await h.prisma.routeRunStop.findUniqueOrThrow({ where: { id: s.rows[0].stopId } });
    expect(stop.customerId).toBe(s.target.id);
    const rows = await h.prisma.auditLog.findMany({
      where: { entityId: s.rows[0].stopId, action: "route-stop.customer-moved" },
    });
    expect(rows.map((r) => (r.meta as any).reason)).toEqual([null]);
  });

  it("an OPERATOR cannot move a delivered route order (403, nothing written); an admin can", async () => {
    const s = await seed("operator");
    await deliver(s);
    await finishRun(s);
    await expect(move(s, 0, {}, s.operator)).rejects.toMatchObject({ status: 403 });
    const stop = await h.prisma.routeRunStop.findUniqueOrThrow({ where: { id: s.rows[0].stopId } });
    expect(stop.customerId).toBe(s.rows[0].customerId);
    await move(s);
  });

  it("a plain move back to the old customer (no undoOf, no reason) is not recorded as an Undo", async () => {
    const s = await seed("plainback");
    await deliver(s);
    await finishRun(s);
    await move(s);
    await move(s, 0, { customerId: s.rows[0].customerId, reason: undefined });
    const stop = await h.prisma.routeRunStop.findUniqueOrThrow({ where: { id: s.rows[0].stopId } });
    expect(stop.customerId).toBe(s.rows[0].customerId);
    const autos = await h.prisma.auditLog.findMany({
      where: { entityId: { in: [s.rows[0].invoiceId, s.rows[0].stopId] } },
    });
    expect(autos.filter((r) => String((r.meta as any)?.reason).startsWith("Undo of"))).toEqual([]);
  });

  it("an undoOf that names an older move is a normal move, not recorded as an Undo", async () => {
    const s = await seed("olderundo");
    await deliver(s);
    await finishRun(s);
    const out: any = await move(s);
    await move(s, 0, {
      customerId: s.rows[0].customerId,
      reason: "oops",
      undoOf: out.customerMoveId,
    });
    // A third move (to the target again), then "undo" naming the FIRST move: it is not the latest move.
    await move(s, 0, { reason: "again" });
    await move(s, 0, {
      customerId: s.rows[0].customerId,
      reason: undefined,
      undoOf: out.customerMoveId,
    });
    const rows = await h.prisma.auditLog.findMany({
      where: { entityId: s.rows[0].stopId, action: "route-stop.customer-moved" },
    });
    expect(rows.filter((r) => (r.meta as any).reason === null)).toHaveLength(1); // the last one
    expect(rows.filter((r) => String((r.meta as any).reason).startsWith("Undo of"))).toEqual([]);
  });
});
