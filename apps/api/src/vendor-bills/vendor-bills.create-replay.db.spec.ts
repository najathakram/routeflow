/**
 * POST /vendor-bills sent twice because the first answer was lost, against real Postgres.
 * Collected only by `jest.db.config.js`; run with `npm run local:test:db`.
 */
import { describeDb } from "../common/testing/db-spec";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import {
  setupBillUnitRig,
  type BillUnitWorld,
  type CreateWidget,
} from "./testing/bill-unit-db-rig";

const WIDGET: CreateWidget = (prisma, name, tenantId) =>
  prisma.product.create({
    data: { name, tenantId, unit: "ea", pricePerUnit: 10, currentStock: 0 },
  });

describeDb("a lost answer on POST /vendor-bills — real Postgres", () => {
  let rig: Awaited<ReturnType<typeof setupBillUnitRig>>;
  const tenants: string[] = [];
  beforeAll(async () => {
    rig = await setupBillUnitRig(WIDGET);
    // the rig mocks the matcher; today's duplicate check is what (c) measures
    (rig.bills as any).duplicateMatch = new DuplicateMatchService(rig.prisma);
  });
  afterAll(async () => {
    const where = { tenantId: { in: tenants } };
    const pos = await rig.prisma.purchaseOrder.findMany({ where, select: { id: true } });
    const poId = { in: pos.map((p) => p.id) };
    await rig.prisma.purchaseOrderItem.deleteMany({ where: { poId } });
    // bills point at the POs, so they go first
    await rig.prisma.vendorBill.updateMany({ where, data: { purchaseOrderId: null } });
    await rig.prisma.purchaseOrder.deleteMany({ where });
    await rig.cleanup();
  });

  const counts = async ({ tenantId }: BillUnitWorld) => {
    const where = { tenantId };
    return {
      bills: await rig.prisma.vendorBill.count({ where }),
      purchaseOrders: await rig.prisma.purchaseOrder.count({ where }),
      stockMovements: await rig.prisma.stockMovement.count({ where }),
      expenses: await rig.prisma.expense.count({ where }),
    };
  };

  /** The first POST (answer thrown away), then the same body and key again. */
  const sendTwice = async (label: string, extra: Record<string, unknown>, key?: string) => {
    const w = await rig.seedWorld(label);
    tenants.push(w.tenantId);
    const body = {
      supplierId: w.supplierId,
      billDate: "2026-01-15",
      items: [rig.line(w)],
      ...extra,
    };
    const post = () =>
      rig.inTenant(w, () => (rig.bills as any).create(body, w.userId, key) as Promise<any>);
    await post();
    const first = await counts(w);
    const second = await post().then(
      () => "saved",
      (e: any) => e.getResponse?.().code ?? e.message,
    );
    const after = await counts(w);
    console.log(label, JSON.stringify({ first, second, after }));
    return { w, after };
  };

  const ONE = { bills: 1, stockMovements: 0, expenses: 0 };

  it("(a) no supplier invoice number: one bill", async () => {
    const { after } = await sendTwice("a", {}, "bill-key-a");
    expect(after).toEqual({ ...ONE, purchaseOrders: 0 });
  });

  it("(b) with createPurchaseOrder: one bill, one PO", async () => {
    const { after } = await sendTwice("b", { createPurchaseOrder: true }, "bill-key-b");
    expect(after).toEqual({ ...ONE, purchaseOrders: 1 });
  });

  it("(c) with a supplier invoice number and no key: today's duplicate check holds", async () => {
    const { after } = await sendTwice("c", { supplierInvoiceNumber: "INV-1" });
    expect(after).toEqual({ ...ONE, purchaseOrders: 0 });
  });
});
