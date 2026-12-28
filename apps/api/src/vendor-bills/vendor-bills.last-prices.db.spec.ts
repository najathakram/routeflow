/**
 * W-3053 against real Postgres: GET /vendor-bills/last-prices. What a supplier last charged for a product, per
 * case size, from RECEIVED, non-void bills only. Run with `npm run local:test:db`.
 */
import { describeDb } from "../common/testing/db-spec";
import {
  setupBillUnitRig,
  type BillUnitWorld,
  type CreateWidget,
} from "./testing/bill-unit-db-rig";

const WIDGET: CreateWidget = (prisma, name, tenantId) =>
  prisma.product.create({
    data: {
      name,
      tenantId,
      unit: "ea",
      unitsPerBox: 144,
      pricePerUnit: 20,
      currentStock: 0,
      costingMethod: "AVCO",
    },
  });

describeDb("W-3053 last billed price per supplier and pack — real Postgres", () => {
  let rig: Awaited<ReturnType<typeof setupBillUnitRig>>;
  beforeAll(async () => {
    rig = await setupBillUnitRig(WIDGET);
  });
  afterAll(() => rig.cleanup());

  const lastPrices = (w: BillUnitWorld, supplierId = w.supplierId) =>
    rig.inTenant(w, () => rig.bills.lastBilledPrices(supplierId));
  const short = async (w: BillUnitWorld) =>
    (await lastPrices(w)).map((p) => [p.packSize, p.unitCost, p.billedOn.slice(0, 10)]);
  const bill = async (w: BillUnitWorld, lines: object[], billDate: string, received?: string) => {
    const made = await rig.createBill(
      w,
      lines.map((l) => rig.line(w, l as Record<string, unknown>)),
      billDate,
    );
    await rig.receive(w, made.id);
    if (received)
      await rig.prisma.vendorBill.update({
        where: { id: made.id },
        data: { receivedDate: new Date(`${received}T15:00:00.000Z`) },
      });
    return made;
  };

  it("the last case price comes back as billed", async () => {
    const w = await rig.seedWorld("exact");
    await bill(w, [{ qty: 100, unitCost: 10, packSize: 144 }], "2026-01-10", "2026-01-12");
    expect(await lastPrices(w)).toEqual([
      {
        productId: w.productId,
        packSize: 144,
        unitCost: 10,
        billedOn: "2026-01-10T00:00:00.000Z",
      },
    ]);
  });

  it("per pack: both rows, a stated piece is 1, a line that says nothing is null", async () => {
    const w = await rig.seedWorld("packs");
    await bill(w, [{ unitCost: 10, packSize: 12 }], "2026-01-10", "2026-01-10");
    await bill(w, [{ unitCost: 19, packSize: 24 }], "2026-01-20", "2026-01-20");
    await bill(w, [{ unitCost: 0.9, unitLabel: "Piece" }], "2026-01-21", "2026-01-21");
    await bill(w, [{ unitCost: 0.8 }], "2026-01-22", "2026-01-22");
    expect(await short(w)).toEqual([
      [1, 0.9, "2026-01-21"],
      [12, 10, "2026-01-10"],
      [24, 19, "2026-01-20"],
      [null, 0.8, "2026-01-22"],
    ]);
  });

  it("not counted: draft, reverted, voided, lot, split line, 0.00, -5.00, other supplier or tenant", async () => {
    const w = await rig.seedWorld("not");
    const other = await rig.seedWorld("other");
    await rig.createBill(w, [rig.line(w, { packSize: 12 })]);
    const reverted = await bill(w, [{ packSize: 12 }], "2026-01-10");
    await rig.inTenant(w, () => rig.bills.revertToDraft(reverted.id, w.userId));
    const voided = await bill(w, [{ packSize: 12 }], "2026-01-11");
    await rig.inTenant(w, () => rig.bills.voidBill(voided.id, w.userId));
    const mixed = await bill(
      w,
      [
        { qty: 1, unitCost: 70, packSize: 7, unitLabel: "7 pieces" },
        { unitCost: 0, packSize: 12 },
        { qty: 1, unitCost: -5, packSize: 12 },
        { unitCost: 33, packSize: 12 },
      ],
      "2026-01-12",
    );
    await rig.prisma.vendorBillItem.updateMany({
      where: { vendorBillId: mixed.id, unitCost: 33 },
      data: { familyGroupId: "g1" },
    });
    expect(await lastPrices(w)).toEqual([]);
    await bill(w, [{ unitCost: 10, packSize: 12 }], "2026-01-01");
    expect(await short(w)).toEqual([[12, 10, "2026-01-01"]]);
    expect(await lastPrices(w, other.supplierId)).toEqual([]);
    expect(await lastPrices(other, w.supplierId)).toEqual([]);
  });

  it("newest by bill date, never later than the day it was received; the larger quantity on one bill", async () => {
    const w = await rig.seedWorld("newest");
    await bill(w, [{ unitCost: 11, packSize: 12 }], "2025-12-01", "2025-12-02");
    await bill(w, [{ unitCost: 9, packSize: 12 }], "2025-11-01", "2025-12-20");
    expect(await short(w)).toEqual([[12, 11, "2025-12-01"]]);
    await bill(w, [{ unitCost: 8, packSize: 12 }], "2062-01-05", "2025-12-10");
    expect(await short(w)).toEqual([[12, 8, "2025-12-10"]]);
    await bill(
      w,
      [
        { qty: 2, unitCost: 14, packSize: 12 },
        { qty: 40, unitCost: 12, packSize: 12 },
      ],
      "2025-12-15",
      "2025-12-16",
    );
    expect(await short(w)).toEqual([[12, 12, "2025-12-15"]]);
  });

  it("received in the evening: the business's day, not the UTC one", async () => {
    const w = await rig.seedWorld("evening");
    const made = await bill(w, [{ unitCost: 8, packSize: 12 }], "2062-01-05");
    const at = async (receivedDate: string, timezone: string) => {
      await rig.prisma.tenantConfig.upsert({
        where: { tenantId: w.tenantId },
        create: { tenantId: w.tenantId, timezone },
        update: { timezone },
      });
      await rig.prisma.vendorBill.update({
        where: { id: made.id },
        data: { receivedDate: new Date(receivedDate) },
      });
      return (await lastPrices(w))[0].billedOn;
    };
    const evening = "2025-12-28T02:30:00.000Z";
    expect(await at(evening, "America/Chicago")).toBe("2025-12-27T00:00:00.000Z");
    expect(await at(evening, "UTC")).toBe("2025-12-28T00:00:00.000Z");
    expect(await at("2025-12-27T20:00:00.000Z", "Asia/Tokyo")).toBe("2025-12-28T00:00:00.000Z");
  });

  it("one read gives every product of the supplier, and none of another supplier or tenant", async () => {
    const w = await rig.seedWorld("every");
    const elsewhere = await rig.seedWorld("elsewhere");
    const second = await WIDGET(rig.prisma, `Widget 2 ${w.tenantId}`, w.tenantId);
    const other = await rig.prisma.supplier.create({
      data: { name: `Other ${w.tenantId}`, tenantId: w.tenantId },
    });
    const made = await bill(w, [{ unitCost: 10, packSize: 12 }], "2026-01-10");
    const custom = { description: "No product", qty: 1, qtyReceived: 1, unitCost: 3 };
    await rig.prisma.vendorBillItem.create({
      data: { ...custom, vendorBillId: made.id, tenantId: w.tenantId },
    });
    await bill(w, [{ productId: second.id, unitCost: 7, packSize: 6 }], "2026-01-11");
    await bill({ ...w, supplierId: other.id }, [{ unitCost: 99, packSize: 12 }], "2026-01-12");
    await bill(elsewhere, [{ unitCost: 88, packSize: 12 }], "2026-01-12");
    const of = (rows: { productId: string; unitCost: number }[]) =>
      rows.map((p) => [p.productId, p.unitCost]).sort();
    expect(of(await lastPrices(w))).toEqual(
      [
        [w.productId, 10],
        [second.id, 7],
      ].sort(),
    );
    expect(of(await lastPrices(w, other.id))).toEqual([[w.productId, 99]]);
    expect(of(await lastPrices(elsewhere))).toEqual([[elsewhere.productId, 88]]);
    await expect(lastPrices(w, "")).rejects.toMatchObject({ status: 400 });
  });
});
