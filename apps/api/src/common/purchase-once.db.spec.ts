/**
 * W-3675 against real Postgres, with the real writers: a stock purchase entered as an expense makes its bill, the bill is
 * paid, edited or voided, and money out and the expense reports count the purchase once.
 * Collected only by `jest.db.config.js`; run with `npm run local:test:db`.
 */
import { BookkeepingService } from "../bookkeeping/bookkeeping.service";
import {
  setupBillUnitRig,
  type BillUnitWorld,
  type CreateWidget,
} from "../vendor-bills/testing/bill-unit-db-rig";
import { describeDb } from "./testing/db-spec";

const WIDGET: CreateWidget = (prisma, name, tenantId) =>
  prisma.product.create({
    data: { name, tenantId, unit: "ea", pricePerUnit: 15, currentStock: 0 },
  });

describeDb("W-3675 a purchase counts once (real Postgres)", () => {
  let rig: Awaited<ReturnType<typeof setupBillUnitRig>>;
  let books: BookkeepingService;
  const tenants: string[] = [];

  beforeAll(async () => {
    rig = await setupBillUnitRig(WIDGET);
    const none = {} as any;
    books = new BookkeepingService(rig.prisma, none, none, rig.bills, none, none);
  }, 120_000);
  afterAll(async () => {
    const where = { tenantId: { in: tenants } };
    await rig.prisma.expense.deleteMany({ where });
    await rig.prisma.expenseCategory.deleteMany({ where });
    await rig.cleanup();
  }, 120_000);

  /** 100.00 entered as an expense on 15 June; its bill is made by the service. `goods` of it are a product line, all in. */
  async function buy(label: string, goods = 100, received = true) {
    const w = await rig.seedWorld(label);
    tenants.push(w.tenantId);
    const category = await rig.prisma.expenseCategory.create({
      data: { tenantId: w.tenantId, name: "Inventory Purchase", code: "INVENTORY_PURCHASE" },
    });
    const body = {
      categoryId: category.id,
      supplierId: w.supplierId,
      amount: 100,
      date: "2026-06-15",
      description: "Stock run",
    };
    const { id } = await rig.inTenant(w, () => books.createExpense(body, w.userId));
    const saved = await rig.prisma.expense.findUniqueOrThrow({ where: { id } });
    const vendorBillId = saved.vendorBillId as string;
    const line = { vendorBillId, tenantId: w.tenantId, qty: 1 };
    const lines = [
      { ...line, description: "Widget", productId: w.productId, unitCost: goods },
      { ...line, description: "Pallets", productId: null, unitCost: 100 - goods },
    ];
    await rig.prisma.vendorBillItem.createMany({
      data: lines.filter((l) => l.unitCost > 0),
    });
    if (received && goods > 0)
      await rig.inTenant(w, () =>
        rig.bills.receive(vendorBillId, { acknowledgeUnlinked: true }, w.userId),
      );
    return { w, categoryId: category.id, expenseId: id, billId: vendorBillId };
  }
  const pay = async (w: BillUnitWorld, billId: string, amount: number, on: string) => {
    const paid: any = await rig.inTenant(w, () =>
      rig.bills.recordPayment(billId, { amount, method: "CASH" }, w.userId),
    );
    // the day is set on the row: this route stamps the moment of the call
    await rig.prisma.billPayment.updateMany({
      where: { vendorBillId: billId, id: paid.payments[0].id },
      data: { paidAt: new Date(`${on}T00:00:00.000Z`) },
    });
  };
  const figures = (w: BillUnitWorld, from = "2026-06-01", to = "2026-06-30") =>
    rig.inTenant(w, async () => [
      (await books.getCashFlow(from, to)).totalOut,
      (await books.getProfitAndLoss(from, to)).operatingExpenses,
      (await books.getExpenseDetailsReport(from, to)).total,
    ]);

  it("unpaid, then paid: 100.00 out both times, never an expense in profit", async () => {
    const { w, billId, categoryId } = await buy("paid");
    expect(await figures(w)).toEqual([100, 0, 0]);
    await pay(w, billId, 100, "2026-06-20");
    expect(await figures(w)).toEqual([100, 0, 0]);
    const own = await rig.inTenant(w, () =>
      books.getExpenseDetailsReport("2026-06-01", "2026-06-30", categoryId),
    );
    expect(own.total).toBe(0);
  });

  it("the part of the bill that is not goods stays an expense", async () => {
    expect(await figures((await buy("mixed", 60)).w)).toEqual([100, 40, 40]);
    expect(await figures((await buy("no goods", 0)).w)).toEqual([100, 100, 100]);
    expect(await figures((await buy("not in yet", 100, false)).w)).toEqual([100, 100, 100]);
  });

  it("the bill grown to 150.00 and paid in two months: 100.00 in June, 50.00 in July", async () => {
    const { w, billId } = await buy("grown");
    await rig.prisma.vendorBill.update({ where: { id: billId }, data: { totalOwed: 150 } });
    await pay(w, billId, 60, "2026-06-20");
    await pay(w, billId, 90, "2026-07-05");
    expect(await figures(w)).toEqual([100, 50, 50]); // the 50.00 added is not in the goods
    expect((await figures(w, "2026-07-01", "2026-07-31"))[0]).toBe(50);
    expect((await figures(w, "2026-06-01", "2026-07-31"))[0]).toBe(150);
  });

  it("the bill voided or deleted: the expense counts again", async () => {
    const voided = await buy("voided");
    await rig.inTenant(voided.w, () => rig.bills.voidBill(voided.billId, voided.w.userId));
    expect(await figures(voided.w)).toEqual([100, 100, 100]);
    const gone = await buy("gone");
    await rig.prisma.vendorBillItem.deleteMany({ where: { vendorBillId: gone.billId } });
    await rig.prisma.vendorBill.delete({ where: { id: gone.billId } });
    expect(await figures(gone.w)).toEqual([100, 100, 100]);
  });

  it("the expense deleted, its bill paid: the payment counts", async () => {
    const { w, billId, expenseId } = await buy("deleted");
    await pay(w, billId, 100, "2026-06-20");
    await rig.inTenant(w, () => books.deleteExpense(expenseId));
    expect(await figures(w)).toEqual([100, 0, 0]);
  });
});
