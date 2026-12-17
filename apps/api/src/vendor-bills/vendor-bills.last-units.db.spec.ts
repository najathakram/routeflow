/**
 * W-2213 P2 against real Postgres: GET /vendor-bills/last-units. The unit a supplier last billed a
 * product in comes only from RECEIVED, non-void bills, and never from a lot or a split child.
 * Collected only by `jest.db.config.js`; run with `npm run local:test:db`.
 */
import { describeDb } from "../common/testing/db-spec";
import {
  setupBillUnitRig,
  type BillUnitWorld,
  type CreateWidget,
} from "./testing/bill-unit-db-rig";

// Product A: 5 a box, 20 pieces at 9.0000.
const WIDGET: CreateWidget = (prisma, name, tenantId) =>
  prisma.product.create({
    data: {
      name,
      tenantId,
      unit: "ea",
      unitsPerBox: 5,
      pricePerUnit: 10,
      currentStock: 20,
      averageCost: 9,
      costingMethod: "AVCO",
    },
  });

describeDb("W-2213 last billed unit per supplier — real Postgres", () => {
  let rig: Awaited<ReturnType<typeof setupBillUnitRig>>;
  beforeAll(async () => {
    rig = await setupBillUnitRig(WIDGET);
  });
  afterAll(() => rig.cleanup());

  const lastUnits = (w: BillUnitWorld, productIds: string[], supplierId = w.supplierId) =>
    rig.inTenant(w, () => rig.bills.lastBilledUnits(supplierId, productIds));
  const receivedBill = async (w: BillUnitWorld, items: unknown[], billDate: string) => {
    const bill = await rig.createBill(w, items, billDate);
    await rig.receive(w, bill.id);
    return bill;
  };

  it("last unit comes from received, non-void bills only", async () => {
    const w = await rig.seedWorld("void");
    await receivedBill(w, [rig.line(w, { packSize: 5 })], "2026-01-10");
    // Newer bill in pieces, received then voided: it falls out.
    const newer = await receivedBill(
      w,
      [rig.line(w, { unitCost: 10, unitLabel: "Piece" })],
      "2026-01-20",
    );
    expect(await lastUnits(w, [w.productId])).toEqual([
      { productId: w.productId, packSize: null, unitLabel: "Piece", pieceCost: 10 },
    ]);
    await rig.inTenant(w, () => rig.bills.voidBill(newer.id, w.userId));
    expect(await lastUnits(w, [w.productId])).toEqual([
      { productId: w.productId, packSize: 5, unitLabel: null, pieceCost: 10 },
    ]);
  });

  it("a draft and a reverted bill are ignored", async () => {
    const w = await rig.seedWorld("draft");
    await rig.createBill(w, [rig.line(w, { packSize: 5 })]);
    expect(await lastUnits(w, [w.productId])).toEqual([]);
    const bill = await receivedBill(w, [rig.line(w, { packSize: 5 })], "2026-01-12");
    await rig.inTenant(w, () => rig.bills.revertToDraft(bill.id, w.userId));
    expect(await lastUnits(w, [w.productId])).toEqual([]);
  });

  it("a lot is ignored", async () => {
    const w = await rig.seedWorld("lot");
    await receivedBill(
      w,
      [rig.line(w, { qty: 1, unitCost: 70, packSize: 7, unitLabel: "7 Pieces" })],
      "2026-01-12",
    );
    expect(await lastUnits(w, [w.productId])).toEqual([]);
  });

  it("another supplier's bill is ignored, and many products come in one call", async () => {
    const w = await rig.seedWorld("many");
    const other = await rig.prisma.supplier.create({
      data: { name: "Other", tenantId: w.tenantId },
    });
    const second = await rig.prisma.product.create({
      data: {
        name: "Gadget",
        unit: "ea",
        pricePerUnit: 5,
        currentStock: 0,
        costingMethod: "AVCO",
        tenantId: w.tenantId,
      },
    });
    await receivedBill(
      w,
      [
        rig.line(w, { packSize: 5 }),
        rig.line(w, { productId: second.id, unitCost: 2, unitLabel: "Piece" }),
      ],
      "2026-01-10",
    );
    expect(await lastUnits(w, [w.productId], other.id)).toEqual([]);
    const rows = await lastUnits(w, [w.productId, second.id]);
    expect(rows.map((r) => [r.productId, r.packSize, r.unitLabel, r.pieceCost]).sort()).toEqual(
      [
        [w.productId, 5, null, 10],
        [second.id, null, "Piece", 2],
      ].sort(),
    );
  });

  it("a line with a NULL tenantId is found through its bill's tenant", async () => {
    const w = await rig.seedWorld("nulltenant");
    const bill = await receivedBill(w, [rig.line(w, { packSize: 5 })], "2026-01-10");
    await rig.prisma.vendorBillItem.updateMany({
      where: { vendorBillId: bill.id },
      data: { tenantId: null },
    });
    expect(await lastUnits(w, [w.productId])).toEqual([
      { productId: w.productId, packSize: 5, unitLabel: null, pieceCost: 10 },
    ]);
  });

  it("another tenant's bill is never returned", async () => {
    const a = await rig.seedWorld("tenant-a");
    const b = await rig.seedWorld("tenant-b");
    await receivedBill(a, [rig.line(a, { packSize: 5 })], "2026-01-10");
    // Tenant B asks with tenant A's supplier and product ids.
    expect(await lastUnits(b, [a.productId], a.supplierId)).toEqual([]);
  });

  it("a never-received line of a partly received bill does not count; the later receipt wins", async () => {
    const w = await rig.seedWorld("partial");
    const second = await rig.prisma.product.create({
      data: {
        name: "Gadget",
        unit: "ea",
        pricePerUnit: 5,
        currentStock: 0,
        costingMethod: "AVCO",
        tenantId: w.tenantId,
      },
    });
    const bill = await receivedBill(
      w,
      [
        rig.line(w, { packSize: 5 }),
        rig.line(w, { productId: second.id, unitCost: 2, unitLabel: "Piece" }),
      ],
      "2026-01-10",
    );
    await rig.prisma.vendorBillItem.updateMany({
      where: { vendorBillId: bill.id, productId: second.id },
      data: { qtyReceived: null },
    });
    expect((await lastUnits(w, [w.productId, second.id])).map((r) => r.productId)).toEqual([
      w.productId,
    ]);
    // Two received bills for one product: the one received later wins.
    await receivedBill(w, [rig.line(w, { unitCost: 10, unitLabel: "Piece" })], "2026-01-10");
    expect(await lastUnits(w, [w.productId])).toEqual([
      { productId: w.productId, packSize: null, unitLabel: "Piece", pieceCost: 10 },
    ]);
  });

  it("more than 200 products is refused", async () => {
    const w = await rig.seedWorld("cap");
    const ids = Array.from({ length: 201 }, (_, n) => `p-${n}`);
    await expect(lastUnits(w, ids)).rejects.toMatchObject({ status: 400 });
  });
});
