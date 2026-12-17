import { DriverLocationPruneService } from "./driver-location-prune.service";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-17T03:30:00Z");

function make(tenantIds: string[], batches: string[][] = []) {
  const queue = [...batches];
  const findMany = jest.fn(async () => (queue.shift() ?? []).map((id) => ({ id })));
  const deleteMany = jest.fn(async (a: any) => ({ count: a.where.id.in.length }));
  const prisma = {
    tenant: { findMany: jest.fn().mockResolvedValue(tenantIds.map((id) => ({ id }))) },
    driverLocation: { findMany, deleteMany },
  } as any;
  return { svc: new DriverLocationPruneService(prisma), findMany, deleteMany };
}

describe("DriverLocationPruneService.prune (B184)", () => {
  it("deletes breadcrumbs older than 90 days, per tenant, always carrying the tenantId", async () => {
    const { svc, findMany, deleteMany } = make(["t1"], [["a", "b"]]);
    await expect(svc.prune(NOW)).resolves.toEqual({ deleted: 2 });
    const where = (findMany.mock.calls[0] as any[])[0].where;
    expect(where.tenantId).toBe("t1");
    expect(Math.round((NOW.getTime() - where.recordedAt.lt.getTime()) / DAY)).toBe(90);
    expect(deleteMany).toHaveBeenCalledWith({ where: { tenantId: "t1", id: { in: ["a", "b"] } } });
  });

  it("keeps going to the next tenant when one tenant's prune throws, and is a no-op when empty", async () => {
    const { svc, findMany } = make(["t1", "t2"]);
    findMany.mockRejectedValueOnce(new Error("boom"));
    await expect(svc.prune(NOW)).resolves.toEqual({ deleted: 0 });
    expect(findMany).toHaveBeenCalledTimes(2);
  });
});
