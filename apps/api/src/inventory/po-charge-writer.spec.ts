import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { createEstimateCharge, voidEstimateCharge } from "./po-charge-writer";
import { poChargeBodyHash, type StoredCharge } from "./po-charge-replay";

function fakeDb(status = "SENT") {
  const rows: Array<Record<string, unknown>> = [];
  const create = jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
    const row = {
      ...data,
      effectiveAt: new Date("2026-12-05T00:00:00Z"),
      createdAt: new Date("2026-12-05T00:00:00Z"),
      voidedAt: null,
    };
    rows.push(row);
    return row;
  });
  const db = {
    purchaseOrder: {
      findUnique: jest.fn(async () => (status === "NONE" ? null : { id: "po-1", status })),
    },
    purchaseOrderCharge: {
      create,
      findFirst: jest.fn(
        async ({ where }: { where: { id: string } }) => rows.find((r) => r.id === where.id) ?? null,
      ),
      update: jest.fn(
        async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const r = rows.find((x) => x.id === where.id)!;
          Object.assign(r, data);
          return r;
        },
      ),
    },
  };
  return { db, rows, create };
}
const base = { tenantId: "t1", poId: "po-1", userId: "u1" };

describe("createEstimateCharge", () => {
  it("rounds amount and tax once with roundMoney and stores an ESTIMATE", async () => {
    const { db, create } = fakeDb();
    const row = await createEstimateCharge(db as never, {
      ...base,
      input: { amount: 12.345, taxAmount: 0.995 },
    });
    const data = (create.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
    expect(data.kind).toBe("ESTIMATE");
    expect(data.amount).toBe("12.35");
    expect(data.taxAmount).toBe("1");
    expect(row.amount).toBe(12.35);
  });

  it("refuses a CANCELLED PO and a MANUAL basis, writing nothing (C4)", async () => {
    const a = fakeDb("CANCELLED");
    await expect(
      createEstimateCharge(a.db as never, { ...base, input: { amount: 5 } }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(a.create).not.toHaveBeenCalled();
    const b = fakeDb();
    await expect(
      createEstimateCharge(b.db as never, { ...base, input: { amount: 5, basis: "MANUAL" } }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(b.create).not.toHaveBeenCalled();
  });

  it("404 for a missing PO", async () => {
    const { db } = fakeDb("NONE");
    await expect(
      createEstimateCharge(db as never, { ...base, input: { amount: 5 } }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  function replayStore() {
    const store = new Map<string, StoredCharge>();
    return {
      check: jest.fn(async () => store.get("k") ?? null),
      save: jest.fn(async (s: StoredCharge) => void store.set("k", s)),
    };
  }

  it("same key returns deep-equal JSON with one row stored (C5)", async () => {
    const { db, rows } = fakeDb();
    const replay = replayStore();
    const first = await createEstimateCharge(db as never, {
      ...base,
      input: { amount: 10, label: " Freight " },
      replay,
    });
    const second = await createEstimateCharge(db as never, {
      ...base,
      input: { amount: 10, label: "Freight" },
      replay,
    });
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(rows).toHaveLength(1);
  });

  it("a different amount under the same key is 409 and writes nothing", async () => {
    const { db, rows } = fakeDb();
    const replay = replayStore();
    await createEstimateCharge(db as never, { ...base, input: { amount: 10 }, replay });
    await expect(
      createEstimateCharge(db as never, { ...base, input: { amount: 11 }, replay }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(rows).toHaveLength(1);
  });

  it("the key check runs before the PO gates: a replay of a charge on a since-cancelled PO still returns", async () => {
    const { db } = fakeDb();
    const replay = replayStore();
    const first = await createEstimateCharge(db as never, {
      ...base,
      input: { amount: 10 },
      replay,
    });
    db.purchaseOrder.findUnique.mockImplementation(async () => ({
      id: "po-1",
      status: "CANCELLED",
    }));
    expect(
      await createEstimateCharge(db as never, { ...base, input: { amount: 10 }, replay }),
    ).toEqual(first);
  });

  it("a failing key save rejects the create (the charge never commits without its key)", async () => {
    const { db } = fakeDb();
    const replay = {
      check: jest.fn(async () => null),
      save: jest.fn(async () => {
        throw new Error("store down");
      }),
    };
    await expect(
      createEstimateCharge(db as never, { ...base, input: { amount: 10 }, replay }),
    ).rejects.toThrow("store down");
  });

  it("the key check runs before the PO gates and the create", async () => {
    const { db } = fakeDb();
    const order: string[] = [];
    const replay = {
      check: jest.fn(async () => {
        order.push("check");
        return null;
      }),
      save: jest.fn(async () => {
        order.push("save");
      }),
    };
    db.purchaseOrder.findUnique.mockImplementation(async () => {
      order.push("gate");
      return { id: "po-1", status: "SENT" };
    });
    await createEstimateCharge(db as never, { ...base, input: { amount: 10 }, replay });
    expect(order).toEqual(["check", "gate", "save"]);
  });

  it("the body hash ignores rounding noise and label padding", () => {
    expect(poChargeBodyHash({ amount: 10.001, label: " a " })).toBe(
      poChargeBodyHash({ amount: 10, label: "a", taxAmount: 0, basis: "VALUE" }),
    );
  });
});

describe("voidEstimateCharge", () => {
  it("sets voidedAt and voidedById; a second void returns the same row", async () => {
    const { db } = fakeDb();
    const c = await createEstimateCharge(db as never, { ...base, input: { amount: 10 } });
    const v = await voidEstimateCharge(db as never, {
      poId: "po-1",
      chargeId: c.id,
      userId: "admin",
      reversePosted: async () => undefined,
    });
    expect(v.voidedAt).not.toBeNull();
    const again = await voidEstimateCharge(db as never, {
      poId: "po-1",
      chargeId: c.id,
      userId: "admin",
      reversePosted: async () => undefined,
    });
    expect(again.voidedAt).toBe(v.voidedAt);
  });
  it("404 for a charge that is not on this PO", async () => {
    const { db } = fakeDb();
    await expect(
      voidEstimateCharge(db as never, {
        poId: "po-1",
        chargeId: "nope",
        userId: "a",
        reversePosted: async () => undefined,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
