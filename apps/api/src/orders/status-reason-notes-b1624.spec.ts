/**
 * B1624 unit pins: the status reason line (`statusNote`) never reaches a Prisma call as a field (Prisma throws
 * on an unknown field), and it is appended to the notes read AFTER the compare-and-set, never to the pre-read's.
 * The real-Postgres proof of the lost update is status-reason-notes-b1624.db.spec.ts.
 */
import { OrderStatus } from "@prisma/client";
import { buildStatusUpdateData, claimData, writeStatusIfUnchanged } from "./order-status-claim";
import { confirmPendingAsDriver } from "./driver-edit-access";

const preRead = {
  deliveredAt: null,
  orderDate: null,
  fulfillPath: "PICKUP",
  shippedAt: null,
  notes: "pre-read notes",
} as never;

function fakeDb(lockedNotes: string) {
  const calls: Array<{ op: string; args: any }> = [];
  const order = {
    update: jest.fn(async (args: any) => {
      calls.push({ op: "update", args });
      return { id: "o1", ...args.data };
    }),
    updateMany: jest.fn(async (args: any) => {
      calls.push({ op: "updateMany", args });
      return { count: 1 };
    }),
    findUnique: jest.fn(async (args: any) => {
      calls.push({ op: "findUnique", args });
      return { id: "o1", notes: lockedNotes };
    }),
  };
  return { db: { order } as any, calls };
}

const noStatusNote = (calls: Array<{ op: string; args: any }>) =>
  calls.filter((c) => c.op !== "findUnique").every((c) => !("statusNote" in (c.args.data ?? {})));

describe("B1624: the status reason line", () => {
  it("is built as a line, not as notes from the pre-read", () => {
    const data = buildStatusUpdateData(preRead, OrderStatus.CANCELLED, {
      isDeliveredDemotion: false,
      reason: "customer called",
    });
    expect(data).not.toHaveProperty("notes");
    expect(data.statusNote).toMatch(/^\n\[.+ – status changed to CANCELLED: customer called\]$/);
    expect(claimData(data)).toEqual({ status: OrderStatus.CANCELLED });
  });

  it("writeStatusIfUnchanged: Prisma never sees statusNote; the line joins the notes read after the CAS", async () => {
    const { db, calls } = fakeDb("edited after the pre-read");
    const data = buildStatusUpdateData(preRead, OrderStatus.CONFIRMED, {
      isDeliveredDemotion: false,
      reason: "by phone",
    });
    const row = await writeStatusIfUnchanged(db, "o1", OrderStatus.PENDING, data);
    expect(calls.map((c) => c.op)).toEqual(["update", "findUnique", "update"]);
    expect(noStatusNote(calls)).toBe(true);
    expect(calls[0].args).toEqual({
      where: { id: "o1", status: OrderStatus.PENDING },
      data: { status: OrderStatus.CONFIRMED },
    });
    expect(calls[2].args.data.notes).toBe(`edited after the pre-read${data.statusNote}`);
    expect(row.notes).toBe(`edited after the pre-read${data.statusNote}`);
  });

  it("writeStatusIfUnchanged: no reason, no notes read or write", async () => {
    const { db, calls } = fakeDb("x");
    const data = buildStatusUpdateData(preRead, OrderStatus.CONFIRMED, {
      isDeliveredDemotion: false,
    });
    await writeStatusIfUnchanged(db, "o1", OrderStatus.PENDING, data);
    expect(calls.map((c) => c.op)).toEqual(["update"]);
  });

  it("confirmPendingAsDriver: the claim carries no statusNote; the line is appended under the lock", async () => {
    const { db, calls } = fakeDb("driver-era notes");
    const prisma = {
      tenantTransaction: (fn: (tx: unknown) => unknown) =>
        fn({ ...db, $executeRaw: jest.fn(), $queryRaw: jest.fn(async () => [{ id: "o1" }]) }),
    } as never;
    const data = buildStatusUpdateData(preRead, OrderStatus.CONFIRMED, {
      isDeliveredDemotion: false,
      reason: "on site",
    });
    await confirmPendingAsDriver(prisma, "o1", { role: "OPERATOR", sub: "u1" }, data);
    expect(calls.map((c) => c.op)).toEqual(["updateMany", "findUnique", "update", "findUnique"]);
    expect(noStatusNote(calls)).toBe(true);
    expect(calls[0].args.data).toEqual({ status: OrderStatus.CONFIRMED });
    expect(calls[2].args.data.notes).toBe(`driver-era notes${data.statusNote}`);
  });
});
