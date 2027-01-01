/**
 * W-3629: a supplier payment typed wrong is corrected or removed, on real Postgres and through the real services.
 * Collected only by `jest.db.config.js`; throwaway tenants from the shared bill rig.
 */
import { IdempotencyService } from "../common/idempotency.service";
import { prismaQueryable, waitUntilBlockedBy } from "../common/testing/blocked-wait";
import { describeDb } from "../common/testing/db-spec";
import { VendorBillsController } from "./vendor-bills.controller";
import {
  setupBillUnitRig,
  type BillUnitWorld,
  type CreateWidget,
} from "./testing/bill-unit-db-rig";

const WIDGET: CreateWidget = (prisma, name, tenantId) =>
  prisma.product.create({
    data: { name, tenantId, unit: "ea", pricePerUnit: 10, currentStock: 0 },
  });

/** mulberry32: the same edits on every run, so a red one can be repeated. */
function dice(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

describeDb("W-3629 correct a payment on one supplier bill — real Postgres", () => {
  let rig: Awaited<ReturnType<typeof setupBillUnitRig>>;
  let routes: any;
  let n = 0;
  beforeAll(async () => {
    rig = await setupBillUnitRig(WIDGET);
    Object.assign(rig.bills as any, { idempotency: new IdempotencyService() });
    routes = new VendorBillsController(rig.bills);
  });
  afterAll(async () => rig.cleanup());

  const by = (w: BillUnitWorld) => ({ id: w.userId });
  const newWorld = () => rig.seedWorld(`w3629-${(n += 1)}`);
  /** A received bill of `total`; a supplier credit in the account is drawn onto it, as on every new bill. */
  const billOf = async (w: BillUnitWorld, total: number) => {
    const b = await rig.createBill(w, [rig.line(w, { qty: 1, unitCost: total })]);
    await rig.receive(w, b.id);
    return b.id as string;
  };
  const pay = async (w: BillUnitWorld, id: string, amount: number, key?: string) => {
    const b: any = await rig.inTenant(w, () =>
      routes.recordPayment(id, { amount, method: "CHECK", reference: "CHK-1" }, by(w), key),
    );
    return b.payments[0].id as string;
  };
  const edit = (w: BillUnitWorld, id: string, paymentId: string, body: object) =>
    rig.inTenant<any>(w, () => routes.correctPayment(id, paymentId, body, by(w)));
  const remove = (w: BillUnitWorld, id: string, paymentId: string) =>
    rig.inTenant<any>(w, () => routes.removePayment(id, paymentId, by(w)));
  const impact = (w: BillUnitWorld, id: string, paymentId: string, amount?: number) =>
    rig.inTenant<any>(w, () => routes.paymentImpact(id, paymentId, amount));
  const code = (p: Promise<unknown>) =>
    p.then(
      () => "saved",
      (e: any) => e.getResponse?.().code ?? e.message,
    );
  const bill = async (id: string) => {
    const b = await rig.prisma.vendorBill.findUniqueOrThrow({
      where: { id },
      include: { payments: true },
    });
    const rows = b.payments.reduce((s, p) => s + Number(p.amount), 0);
    expect(Number(b.totalPaid)).toBeCloseTo(rows, 5); // the column is always the sum of the rows
    return { owes: Math.round((Number(b.totalOwed) - rows) * 100) / 100, status: b.status };
  };
  const credits = async (w: BillUnitWorld) =>
    (await rig.prisma.supplierCredit.findMany({ where: { tenantId: w.tenantId } })).map((c) => ({
      amount: Number(c.amount),
      balance: Number(c.balance),
    }));
  const cashOut = async (w: BillUnitWorld) => {
    const rows = await rig.prisma.billPayment.findMany({
      where: { tenantId: w.tenantId, supplierCreditId: null },
    });
    const all = [...rows.map((r) => Number(r.amount)), ...(await credits(w)).map((c) => c.amount)];
    return Math.round(all.reduce((s, a) => s + a, 0) * 100) / 100;
  };
  const history = (id: string, action: string) =>
    rig.prisma.auditLog.findMany({
      where: { entityId: id, action },
      orderBy: { createdAt: "asc" },
    }) as Promise<any[]>;

  it("500.00 typed as 5,000.00: the bill owes 7,500.00 again and no credit is made", async () => {
    const w = await newWorld();
    const id = await billOf(w, 8000);
    const p = await pay(w, id, 5000);
    expect((await bill(id)).owes).toBe(3000);
    await edit(w, id, p, { amount: 500 });
    expect(await bill(id)).toEqual({ owes: 7500, status: "PARTIAL" });
    expect(await credits(w)).toEqual([]);
    const [row] = await history(id, "supplier-bill.payment-edited");
    expect(row.meta.before.amount).toBe(5000);
    expect(row.meta.after.amount).toBe(500);
    expect(row.meta.after).not.toHaveProperty("method");
  });

  it("removed: the bill owes 8,000.00, is RECEIVED again, and History keeps what it was", async () => {
    const w = await newWorld();
    const id = await billOf(w, 8000);
    const p = await pay(w, id, 5000);
    await remove(w, id, p);
    expect(await bill(id)).toEqual({ owes: 8000, status: "RECEIVED" });
    expect(await credits(w)).toEqual([]);
    const [row] = await history(id, "supplier-bill.payment-removed");
    expect(row.meta.before).toMatchObject({ amount: 5000, method: "CHECK", reference: "CHK-1" });
    expect(await code(remove(w, id, p))).toBe("Payment not found");
  });

  it("more than the bill owes: the rest is credit, and going back empties that credit", async () => {
    const w = await newWorld();
    const id = await billOf(w, 800);
    const p = await pay(w, id, 500);
    expect(await impact(w, id, p, 1000)).toMatchObject({
      total: 500,
      toBill: 800,
      toCredit: 200,
      owes: 0,
      backOn: [],
    });
    await edit(w, id, p, { amount: 1000 });
    expect(await bill(id)).toEqual({ owes: 0, status: "PAID" });
    expect(await credits(w)).toEqual([{ amount: 200, balance: 200 }]);
    expect((await impact(w, id, p)).total).toBe(1000);
    expect((await impact(w, id, p, 500)).owes).toBe(300);
    expect((await impact(w, id, p, 0)).owes).toBe(800);
    await edit(w, id, p, { amount: 500 });
    expect(await bill(id)).toEqual({ owes: 300, status: "PARTIAL" });
    expect(await credits(w)).toEqual([{ amount: 0, balance: 0 }]);
    // the emptied credit is used again, not a second one, and is no line on the supplier's statement
    const statement: any = await rig.inTenant(w, () => routes.getSupplierStatement(w.supplierId));
    expect(statement.timeline.map((r: any) => r.type).sort()).toEqual(["BILL", "PAYMENT"]);
    await edit(w, id, p, { amount: 850 });
    expect(await credits(w)).toEqual([{ amount: 50, balance: 50 }]);
  });

  it("credit already used comes back as owed, newest use first, and the person sees it before", async () => {
    const w = await newWorld();
    const id = await billOf(w, 800);
    const p = await pay(w, id, 500);
    await edit(w, id, p, { amount: 1000 });
    const older = await billOf(w, 100);
    const newer = await billOf(w, 60);
    expect((await bill(older)).owes).toBe(0);
    expect((await bill(newer)).owes).toBe(0);
    expect(await credits(w)).toEqual([{ amount: 200, balance: 40 }]);
    // 1,000 -> 890: 110 less credit = 40 unused, all 60 on the newer bill, 10 on the older
    const seen = await impact(w, id, p, 890);
    expect(seen.backOn).toEqual([
      expect.objectContaining({ billId: newer, amount: 60 }),
      expect.objectContaining({ billId: older, amount: 10 }),
    ]);
    await edit(w, id, p, { amount: 890 });
    expect(await credits(w)).toEqual([{ amount: 90, balance: 0 }]);
    expect(await bill(newer)).toEqual({ owes: 60, status: "RECEIVED" });
    expect(await bill(older)).toEqual({ owes: 10, status: "PARTIAL" });
    await edit(w, id, p, { amount: 500 });
    expect(await credits(w)).toEqual([{ amount: 0, balance: 0 }]);
    expect(await bill(older)).toEqual({ owes: 100, status: "RECEIVED" });
    expect(await cashOut(w)).toBe(500);
    const refunded = await rig.prisma.auditLog.count({
      where: { tenantId: w.tenantId, action: "supplier-credit.refunded" },
    });
    expect(refunded).toBe(3);
  });

  it("150.00 of the credit paid another bill: back to 500.00 that bill owes 150.00 again", async () => {
    const w = await newWorld();
    const id = await billOf(w, 800);
    const p = await pay(w, id, 500);
    await edit(w, id, p, { amount: 1000 });
    const other = await billOf(w, 150);
    await edit(w, id, p, { amount: 500 });
    expect(await credits(w)).toEqual([{ amount: 0, balance: 0 }]);
    expect((await bill(other)).owes).toBe(150);
  });

  it.each([
    [undefined, 0, 50, 0],
    [1100, 0, 150, 0],
    [1000.01, 0, 50.01, 0],
    [950, 0, 0, 0],
    [900, 0, 0, 50],
    [500, 300, 0, 150],
    [0, 800, 0, 150],
  ])(
    "150.00 of 200.00 credit used, typed %s: the window's figures are what the save leaves",
    async (amount, owes, creditLeft, back) => {
      const w = await newWorld();
      const id = await billOf(w, 800);
      const p = await pay(w, id, 500);
      await edit(w, id, p, { amount: 1000 });
      const other = await billOf(w, 150);
      const seen = await impact(w, id, p, amount);
      expect([seen.owes, seen.creditLeft]).toEqual([owes, creditLeft]);
      expect(seen.backOn.map((on: any) => on.amount)).toEqual(back ? [back] : []);
      if (amount === 0) await remove(w, id, p);
      else await edit(w, id, p, amount ? { amount } : { method: "ACH" });
      expect((await bill(id)).owes).toBe(owes);
      expect((await bill(other)).owes).toBe(back);
      expect((await credits(w))[0].balance).toBe(creditLeft);
    },
  );

  it("the window reads the payment as it is stored now, and says when it is gone", async () => {
    const w = await newWorld();
    const id = await billOf(w, 800);
    const p = await pay(w, id, 500);
    await edit(w, id, p, { amount: 700, method: "ACH", paidAt: "2026-11-03", reference: "R-2" });
    const stored = await rig.prisma.billPayment.findUniqueOrThrow({ where: { id: p } });
    expect(await impact(w, id, p)).toMatchObject({
      total: 700,
      owes: 100,
      payment: { method: "ACH", paidAt: stored.paidAt, reference: "R-2", notes: null },
    });
    await remove(w, id, p);
    await expect(impact(w, id, p, 600)).rejects.toMatchObject({ status: 404 });
  });

  it("removing a payment whose credit was used takes back both", async () => {
    const w = await newWorld();
    const id = await billOf(w, 800);
    const p = await pay(w, id, 500);
    await edit(w, id, p, { amount: 1000 });
    const other = await billOf(w, 150);
    await remove(w, id, p);
    expect((await bill(id)).owes).toBe(800);
    expect((await bill(other)).owes).toBe(150);
    expect(await cashOut(w)).toBe(0);
  });

  it("only the details: the split stays, the credit's day, method and reference follow", async () => {
    const w = await newWorld();
    const id = await billOf(w, 800);
    const p = await pay(w, id, 500);
    await edit(w, id, p, { amount: 1000 });
    const before = await rig.prisma.billPayment.findUniqueOrThrow({ where: { id: p } });
    await edit(w, id, p, {
      amount: 1000,
      method: "ACH",
      paidAt: "2026-11-03",
      reference: "",
      notes: "paid from savings",
    });
    const row = await rig.prisma.billPayment.findUniqueOrThrow({ where: { id: p } });
    const credit = await rig.prisma.supplierCredit.findFirstOrThrow({
      where: { tenantId: w.tenantId },
    });
    expect(row).toMatchObject({ method: "ACH", reference: null, notes: "paid from savings" });
    expect(row.paidAt.toISOString().slice(0, 10)).toBe("2026-11-03");
    expect(credit.receivedAt).toEqual(row.paidAt);
    expect(credit).toMatchObject({ method: "ACH", reference: null });
    expect([Number(row.amount), Number(credit.amount)]).toEqual([800, 200]);
    // the same day sent again keeps the stored moment, and a save that changes nothing writes no History
    const rows = (await history(id, "supplier-bill.payment-edited")).length;
    await edit(w, id, p, { amount: 1000, method: "ACH", paidAt: "2026-11-03", reference: " " });
    const again = await rig.prisma.billPayment.findUniqueOrThrow({ where: { id: p } });
    expect(again.paidAt).toEqual(row.paidAt);
    expect(before.paidAt).not.toEqual(row.paidAt);
    expect(await history(id, "supplier-bill.payment-edited")).toHaveLength(rows);
    expect(await credits(w)).toEqual([{ amount: 200, balance: 200 }]);
  });

  it("a bill without a supplier gets one there, only when money is left over", async () => {
    const w = await newWorld();
    const id = await billOf(w, 800);
    const p = await pay(w, id, 500);
    await rig.prisma.vendorBill.update({ where: { id }, data: { supplierId: null } });
    expect(await impact(w, id, p, 1000)).toMatchObject({ needsSupplier: true });
    expect(await code(edit(w, id, p, { amount: 1000 }))).toBe("BILL_PAYMENT_NO_SUPPLIER");
    const stranger = await newWorld();
    expect(await code(edit(w, id, p, { amount: 1000, supplierId: stranger.supplierId }))).toBe(
      "Supplier not found",
    );
    expect((await bill(id)).owes).toBe(300); // refused = nothing written
    await edit(w, id, p, { amount: 700 });
    await edit(w, id, p, { amount: 1000, supplierId: w.supplierId });
    expect(await credits(w)).toEqual([{ amount: 200, balance: 200 }]);
    const saved = await rig.prisma.vendorBill.findUniqueOrThrow({ where: { id } });
    expect(saved.supplierId).toBe(w.supplierId);
  });

  it("a payment over several bills waits for its own way; a statement's row is edited on its bill", async () => {
    const w = await newWorld();
    const id = await billOf(w, 800);
    const group: any = await rig.inTenant(w, () =>
      routes.recordSupplierPayment(
        {
          supplierId: w.supplierId,
          totalAmount: 500,
          method: "CASH",
          allocations: [{ vendorBillId: id, amount: 500 }],
        },
        by(w),
      ),
    );
    const p = group.payments[0].id;
    const correctable = async () => {
      const b: any = await rig.inTenant(w, () => routes.findOne(id));
      return b.payments[0].correctable;
    };
    expect(await code(edit(w, id, p, { amount: 400 }))).toBe("BILL_PAYMENT_IN_GROUP");
    expect(await code(remove(w, id, p))).toBe("BILL_PAYMENT_IN_GROUP");
    expect(await correctable()).toBe(false);
    const scan = await rig.prisma.supplierStatementScan.create({
      data: {
        tenantId: w.tenantId,
        fileHash: `w3629-${p}`,
        extractedPayload: {},
        appliedPaymentGroupId: group.paymentGroupId,
      },
    });
    expect(await correctable()).toBe(true);
    await edit(w, id, p, { amount: 400 });
    expect((await bill(id)).owes).toBe(400);
    await rig.prisma.supplierStatementScan.delete({ where: { id: scan.id } });
  });

  it("a drawn credit is not a payment to edit; another business finds nothing", async () => {
    const w = await newWorld();
    const id = await billOf(w, 800);
    const p = await pay(w, id, 500);
    await edit(w, id, p, { amount: 1000 });
    const other = await billOf(w, 150);
    const [draw] = await rig.prisma.billPayment.findMany({ where: { vendorBillId: other } });
    expect(await code(edit(w, other, draw.id, { amount: 10 }))).toBe("BILL_PAYMENT_NOT_CASH");
    const stranger = await newWorld();
    expect(await code(edit(stranger, id, p, { amount: 10 }))).toBe("Bill not found");
    expect(await code(remove(stranger, id, p))).toBe("Bill not found");
    expect(await code(impact(stranger, id, p))).toBe("Bill not found");
  });

  it("a void bill stays void and takes no more than it had; the rest is credit", async () => {
    const w = await newWorld();
    const id = await billOf(w, 800);
    const p = await pay(w, id, 500);
    await rig.prisma.vendorBill.update({ where: { id }, data: { status: "VOID" } });
    expect((await impact(w, id, p, 400)).owes).toBeNull(); // a void bill owes nothing
    await edit(w, id, p, { amount: 600 });
    expect(await bill(id)).toEqual({ owes: 300, status: "VOID" });
    expect(await credits(w)).toEqual([{ amount: 100, balance: 100 }]);
    await remove(w, id, p);
    expect((await bill(id)).status).toBe("VOID");
    expect(await cashOut(w)).toBe(0);
  });

  it("a bill that can take nothing: the row goes and all of it is credit", async () => {
    const w = await newWorld();
    const id = await billOf(w, 800);
    const p = await pay(w, id, 300);
    await pay(w, id, 500);
    await rig.prisma.vendorBill.update({ where: { id }, data: { totalOwed: 500 } }); // an older overpaid bill
    await edit(w, id, p, { amount: 250 });
    expect(await rig.prisma.billPayment.findUnique({ where: { id: p } })).toBeNull();
    expect(await bill(id)).toEqual({ owes: 0, status: "PAID" });
    expect(await credits(w)).toEqual([{ amount: 250, balance: 250 }]);
  });

  it("an expense marked Paid with its bill is not Paid once the bill owes again", async () => {
    const w = await newWorld();
    const id = await billOf(w, 800);
    const p = await pay(w, id, 800);
    const expense = await rig.prisma.expense.create({
      data: {
        tenantId: w.tenantId,
        vendorBillId: id,
        amount: 800,
        date: new Date("2026-12-01"),
        status: "PAID",
        receivedAt: new Date("2026-12-01"),
        paidAt: new Date("2026-12-02"),
      },
    });
    const now = () => rig.prisma.expense.findUniqueOrThrow({ where: { id: expense.id } });
    await edit(w, id, p, { reference: "CHK-2" });
    expect((await now()).status).toBe("PAID");
    await edit(w, id, p, { amount: 80 });
    expect(await now()).toMatchObject({ status: "RECEIVED", paidAt: null });
    // "Move to supplier credit" makes the bill owe again too, and says so on the expense
    await edit(w, id, p, { amount: 800 });
    await rig.prisma.expense.update({ where: { id: expense.id }, data: { status: "PAID" } });
    await rig.inTenant(w, () => rig.bills.movePaymentToSupplierCredit(id, p, w.userId));
    expect((await now()).status).toBe("RECEIVED");
    await rig.prisma.expense.delete({ where: { id: expense.id } });
  });

  it("two edits at once: the second works from the first one's result", async () => {
    const w = await newWorld();
    const id = await billOf(w, 800);
    const p = await pay(w, id, 500);
    const answers = await Promise.all([
      code(edit(w, id, p, { amount: 1000 })),
      code(edit(w, id, p, { amount: 900 })),
    ]);
    expect(answers).toEqual(["saved", "saved"]);
    const [credit, ...more] = await credits(w);
    expect(more).toEqual([]);
    expect(800 + credit.amount).toBe(await cashOut(w));
    expect([900, 1000]).toContain(await cashOut(w));
  });

  it("a colleague draws the credit during the edit: nothing is saved, and the next try takes it back", async () => {
    const w = await newWorld();
    const id = await billOf(w, 800);
    const p = await pay(w, id, 500);
    await edit(w, id, p, { amount: 1000 });
    let edited!: Promise<string>;
    let drawnOn!: string;
    await rig.prisma.$transaction(
      async (tx) => {
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await tx.$queryRaw`SELECT id FROM "VendorBill" WHERE id = ${id} FOR UPDATE`;
        // The edit has read which bills use its credit (none) and now waits for its own bill
        edited = code(edit(w, id, p, { amount: 500 }));
        expect(await waitUntilBlockedBy(prismaQueryable(rig.prisma), pid)).toBe(true);
        drawnOn = await billOf(w, 150);
      },
      { timeout: 30_000 },
    );
    expect(await edited).toBe("BILL_STATE_CHANGED");
    expect((await bill(id)).owes).toBe(0);
    expect((await bill(drawnOn)).owes).toBe(0);
    expect(await credits(w)).toEqual([{ amount: 200, balance: 50 }]);
    expect(await history(id, "supplier-bill.payment-edited")).toHaveLength(1);
    await edit(w, id, p, { amount: 500 });
    expect((await bill(id)).owes).toBe(300);
    expect((await bill(drawnOn)).owes).toBe(150);
  });

  it("a repeated first press finds the edited payment, and says so when it was removed", async () => {
    const w = await newWorld();
    const id = await billOf(w, 800);
    const p = await pay(w, id, 500, "press");
    await edit(w, id, p, { amount: 50 });
    expect(await pay(w, id, 500, "press")).toBe(p);
    await remove(w, id, p);
    expect(await code(pay(w, id, 500, "press"))).toBe("SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED");
    expect((await bill(id)).owes).toBe(800);
  });

  it("after ten random edits and removals the cash that left is what was last typed", async () => {
    const w = await newWorld();
    const id = await billOf(w, 700);
    const others: string[] = [];
    const typed = new Map<string, number>();
    const random = dice(3629);
    const cents = (max: number) => Math.round(random() * max * 100 + 1) / 100;
    for (let i = 0; i < 10; i += 1) {
      const known = [...typed.keys()];
      const owes = (await bill(id)).owes;
      if (!known.length || (i % 4 === 0 && owes > 1)) {
        const amount = Math.min(owes, cents(300));
        typed.set(await pay(w, id, amount), amount);
      }
      const p = [...typed.keys()][Math.floor(random() * typed.size)];
      const still = await rig.prisma.billPayment.findUnique({ where: { id: p } });
      if (still && i % 5 === 4) {
        await remove(w, id, p);
        typed.delete(p);
      } else if (still) {
        const amount = cents(1200);
        const [was, seen] = [await impact(w, id, p), await impact(w, id, p, amount)];
        const inAccount = async () => (await credits(w)).reduce((s, c) => s + c.balance, 0);
        const before = await inAccount();
        await edit(w, id, p, { amount });
        expect((await bill(id)).owes).toBe(seen.owes);
        expect((await inAccount()) - before).toBeCloseTo(seen.creditLeft - was.creditLeft, 2);
        typed.set(p, amount);
      }
      if (i % 3 === 0) others.push(await billOf(w, cents(200)));
      const expected = [...typed.values()].reduce((s, a) => s + a, 0);
      expect(await cashOut(w)).toBeCloseTo(expected, 2);
      for (const b of [id, ...others]) expect((await bill(b)).owes).toBeGreaterThanOrEqual(0);
      const drawn = await rig.prisma.billPayment.aggregate({
        where: { tenantId: w.tenantId, supplierCreditId: { not: null } },
        _sum: { amount: true },
      });
      const held = await credits(w);
      const used = held.reduce((s, c) => s + c.amount - c.balance, 0);
      expect(used).toBeCloseTo(Number(drawn._sum.amount ?? 0), 2);
      const statement: any = await rig.inTenant(w, () => routes.getSupplierStatement(w.supplierId));
      const owed = await Promise.all([id, ...others].map(async (b) => (await bill(b)).owes));
      expect(statement.outstanding).toBeCloseTo(
        owed.reduce((s, a) => s + a, 0),
        2,
      );
      expect(statement.creditBalance).toBeCloseTo(
        held.reduce((s, c) => s + c.balance, 0),
        2,
      );
    }
  });
});
