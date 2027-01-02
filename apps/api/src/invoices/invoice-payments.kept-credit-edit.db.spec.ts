/**
 * W-1899 PR W1899-1 (D4 and the reopen guard): on a row whose receipt kept credit, a changed amount or an un-confirm is
 * refused (the credit would stay for money that never arrived), every other field still saves, and a row voided by a
 * void that reversed its kept credit cannot be reopened. Real Postgres; fixture in kept-credit.db-fixture.test.ts.
 * SAFETY: throwaway `qa-w1899-*` tenants only; afterAll deletes what it made.
 */
import {
  buildInvoicesService,
  cleanupTenant,
  n,
  seedKeptCredit,
  type KeptCreditSeed,
} from "./testing/kept-credit-db-fixture";
import { InvoicesService } from "./invoices.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { _resetLockPoolForTests } from "../common/db-locks";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { TILL_ADMIN } from "../testing/till-user";

describeDb("W-1899 editing a payment whose receipt kept credit — real Postgres", () => {
  let tenantCtx: TenantContextService;
  let prisma: PrismaService;
  let invoices: InvoicesService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    invoices = await buildInvoicesService(prisma, tenantCtx);
  });
  afterAll(async () => {
    for (const id of tenantIds) await cleanupTenant(prisma, id).catch(() => undefined);
    await prisma?.$disconnect();
    await _resetLockPoolForTests();
  });

  const seed = (label: string, opts?: Parameters<typeof seedKeptCredit>[2]) =>
    seedKeptCredit({ prisma, tenantCtx, invoices, tenantIds }, label, opts);
  const edit = (s: KeptCreditSeed, dto: Record<string, unknown>) =>
    s.asTenant(() =>
      invoices.updatePayment(
        s.invA.id,
        s.rowA.id,
        { amount: 100, method: "CASH", ...dto } as any,
        { user: TILL_ADMIN } as any,
      ),
    );

  it("lowering the amount of a row whose receipt kept credit is refused", async () => {
    const s = await seed("lower");
    const refused = await s.refused(() => edit(s, { amount: 80 }));
    expect(refused).toMatchObject({ status: 409, response: { code: "KEPT_CREDIT_AMOUNT_LOCKED" } });
    expect(n((await s.pay(s.rowA.id)).amount)).toBe(100);
    expect(n((await s.ap()).balance)).toBe(50);
  }, 60_000);

  it("un-confirming such a row is refused", async () => {
    const s = await seed("unconfirm");
    const refused = await s.refused(() => edit(s, { status: "DRAFT" }));
    expect(refused).toMatchObject({ status: 409, response: { code: "KEPT_CREDIT_AMOUNT_LOCKED" } });
    expect((await s.pay(s.rowA.id)).status).toBe("PAID");
  }, 60_000);

  it("method, reference, notes and dates on a kept-credit row still save", async () => {
    const s = await seed("fields");
    await edit(s, { notes: "counted twice", reference: "REF 7", method: "ZELLE" });
    const row = await s.pay(s.rowA.id);
    expect({ notes: row.notes, reference: row.reference, method: row.method }).toEqual({
      notes: "counted twice",
      reference: "REF 7",
      method: "ZELLE",
    });
  }, 60_000);

  it("a reopen of a row whose kept credit was reversed is 409", async () => {
    const s = await seed("reopen");
    await prisma.invoicePayment.update({ where: { id: s.rowA.id }, data: { status: "VOID" } });
    await prisma.advancePayment.update({
      where: { id: s.advance!.id },
      data: { balance: 0, reference: ":REVERSED" },
    });
    const refused = await s.refused(() => edit(s, { status: "PAID" }));
    expect(refused).toMatchObject({
      status: 409,
      response: { code: "PAYMENT_REOPEN_ADVANCE_REVERSED" },
    });
    expect((await s.pay(s.rowA.id)).status).toBe("VOID");
    expect(n((await s.ap()).balance)).toBe(0);
  }, 60_000);

  it("PATCH status VOID on an unconfirmed row still succeeds, with no reason", async () => {
    const s = await seed("draft");
    await prisma.invoicePayment.update({ where: { id: s.rowA.id }, data: { status: "DRAFT" } });
    await edit(s, { status: "VOID" });
    expect((await s.pay(s.rowA.id)).status).toBe("VOID");
  }, 60_000);

  it("the way out the page names: 130.00 on 100.00 voided, then recorded again as 120.00: Paid, 20.00 credit, no 30.00 left", async () => {
    const s = await seed("again", { receipt: 130 });
    const refused = await s.refused(() => edit(s, { amount: 90 }));
    expect(refused).toMatchObject({ response: { code: "KEPT_CREDIT_AMOUNT_LOCKED" } });
    await s.voidRow(s.invA, s.rowA, "STAFF_VOID");
    expect([(await s.inv(s.invA.id)).status, n((await s.ap()).balance)]).toEqual(["SENT", 0]);
    // "Record again" above what is owed goes to the customer form, which keeps the rest as credit
    await s.asTenant(() =>
      invoices.recordStandalonePayment(
        {
          customerId: s.customer.id,
          totalAmount: 120,
          method: "CASH",
          paidAt: "2026-11-20",
          allocations: [{ invoiceId: s.invA.id, amount: 100 }],
        } as any,
        { by: TEST_RECORDER } as any,
      ),
    );
    const a = await prisma.invoice.findUniqueOrThrow({
      where: { id: s.invA.id },
      include: { payments: { where: { status: "PAID" } } },
    });
    expect([a.status, a.payments.map((p) => n(p.amount))]).toEqual(["PAID", [100]]);
    const credit = await prisma.advancePayment.findMany({ where: { tenantId: s.tenantId } });
    expect(credit.map((c) => n(c.balance)).filter(Boolean)).toEqual([20]);
  }, 60_000);

  /** W-3635: the web page offers Edit and Void on every PAID invoice; this is what each one does to the money. */
  describe.each(["no order", "an ordinary order"])("a PAID invoice of 100.00, %s", (kind) => {
    /** Paid by `amounts` (the first is rowA), nothing kept as credit. */
    async function paidBy(label: string, amounts: number[]) {
      const s = await seed(label, { receipt: 100 });
      const { tenantId } = s;
      if (kind !== "no order") {
        const order = await prisma.order.create({
          data: {
            tenantId,
            customerId: s.customer.id,
            status: "DELIVERED",
            subtotal: 100,
            tax: 0,
            total: 100,
          },
        });
        await prisma.invoice.update({ where: { id: s.invA.id }, data: { orderId: order.id } });
      }
      const ids = [s.rowA.id];
      await prisma.invoicePayment.update({
        where: { id: s.rowA.id },
        data: { amount: amounts[0] },
      });
      for (const amount of amounts.slice(1)) {
        const { id: _id, ...row } = s.rowA;
        const made = await (prisma as any)["invoicePayment"].create({ data: { ...row, amount } });
        ids.push(made.id);
      }
      /** The body the web form sends: every field, each time. */
      const save = (over: Record<string, unknown> = {}, id = ids[0]) =>
        s.asTenant(() =>
          invoices.updatePayment(
            s.invA.id,
            id,
            {
              amount: 100,
              method: "CASH",
              paidAt: "2026-11-20",
              settledAt: null,
              reference: null,
              notes: null,
              ...over,
            } as any,
            { user: TILL_ADMIN } as any,
          ),
        );
      const voidIt = (id: string) =>
        s.asTenant(() => invoices.deletePayment(s.invA.id, id, TILL_ADMIN as any));
      const money = async () => {
        const inv = await prisma.invoice.findUniqueOrThrow({
          where: { id: s.invA.id },
          include: { payments: { where: { status: "PAID" } } },
        });
        const paid = inv.payments.reduce((t, p) => t + n(p.amount), 0);
        return { status: inv.status, paid, due: n(inv.total) - paid, stamped: !!inv.paidAt };
      };
      const history = () =>
        prisma.auditLog.count({
          where: { tenantId, action: { in: ["payment.edited", "payment.voided"] } },
        });
      return { s, ids, save, voidIt, money, history };
    }
    const PAID = { status: "PAID", paid: 100, due: 0, stamped: true };

    it("100.00 to 80.00, again, back to 100.00, again: the money follows, one history row per change", async () => {
      const p = await paidBy("down", [100]);
      const down = { status: "PARTIAL", paid: 80, due: 20, stamped: false };
      await p.save({ amount: 80 });
      expect([await p.money(), await p.history()]).toEqual([down, 1]);
      await p.save({ amount: 80 });
      expect([await p.money(), await p.history()]).toEqual([down, 1]);
      await p.save();
      expect([await p.money(), await p.history()]).toEqual([PAID, 2]);
      await p.save();
      expect([await p.money(), await p.history()]).toEqual([PAID, 2]);
    }, 60_000);

    it.each([
      ["date", { paidAt: "2026-11-18" }],
      ["method", { method: "ZELLE" }],
      ["reference", { reference: "REF 7" }],
    ])(
      "only the %s: still Paid, 0.00 due",
      async (_field, change) => {
        const p = await paidBy("field", [100]);
        await p.save(change);
        expect([await p.money(), await p.history()]).toEqual([PAID, 1]);
        await p.save(change);
        expect([await p.money(), await p.history()]).toEqual([PAID, 1]);
      },
      60_000,
    );

    /** R-6099: B's page was opened before A's correction. What B didn't type isn't sent, so A's figure stays. */
    const note = { amount: undefined, method: undefined, paidAt: undefined, settledAt: undefined };
    it.each([
      ["A 80.00, then B's note", [{ amount: 80 }, { ...note, notes: "counted" }]],
      [
        "B's note, then A 80.00",
        [
          { ...note, notes: "counted" },
          { ...note, amount: 80 },
        ],
      ],
    ])(
      "two pages, %s: 80.00, 20.00 due, and the note",
      async (_order, [first, second]) => {
        const p = await paidBy("pages", [100]);
        await p.save(first);
        await p.save({
          reference: undefined,
          ...(second.amount ? { notes: undefined } : {}),
          ...second,
        });
        expect(await p.money()).toEqual({ status: "PARTIAL", paid: 80, due: 20, stamped: false });
        expect((await p.s.pay(p.ids[0])).notes).toBe("counted");
      },
      60_000,
    );

    it("two pages at the same time: 80.00, 20.00 due, and the note", async () => {
      const p = await paidBy("race", [100]);
      await Promise.all([
        p.save({ ...note, amount: 80, notes: undefined }),
        p.save({ ...note, notes: "counted" }),
      ]);
      expect(await p.money()).toEqual({ status: "PARTIAL", paid: 80, due: 20, stamped: false });
      expect((await p.s.pay(p.ids[0])).notes).toBe("counted");
    }, 60_000);

    it("only the amount sent, 100.00 to 80.00: method, reference and bank date stay as stored", async () => {
      const p = await paidBy("refund", [100]);
      const stored = {
        method: "CREDIT_CARD" as const,
        reference: "pi_1",
        settledAt: new Date("2026-11-21"),
      };
      await prisma.invoicePayment.update({ where: { id: p.ids[0] }, data: stored });
      await p.save({ ...note, amount: 80, reference: undefined, notes: undefined });
      expect(await p.money()).toEqual({ status: "PARTIAL", paid: 80, due: 20, stamped: false });
      expect(await p.s.pay(p.ids[0])).toMatchObject(stored);
    }, 60_000);

    it("A's new method stays when B saves a note", async () => {
      const p = await paidBy("method", [100]);
      await p.save({ method: "ZELLE" });
      await p.save({ ...note, notes: "counted" });
      expect((await p.s.pay(p.ids[0])).method).toBe("ZELLE");
    }, 60_000);

    it("an older invoice of 100.00 with 130.00 on it stays Paid when only the note is saved", async () => {
      const p = await paidBy("older", [130]);
      await p.save({ ...note, notes: "counted" });
      await p.save({ amount: 130, notes: "again" }); // an old client sends the amount along
      expect(await p.money()).toMatchObject({ status: "PAID", paid: 130 });
    }, 60_000);

    it("60.00 and 40.00, the 40.00 voided: 60.00 paid, 40.00 due; a save of the 60.00 moves nothing", async () => {
      const p = await paidBy("two", [60, 40]);
      await p.voidIt(p.ids[1]);
      const left = { status: "PARTIAL", paid: 60, due: 40, stamped: false };
      expect([await p.money(), await p.history()]).toEqual([left, 1]);
      await p.save({ amount: 60 });
      await p.voidIt(p.ids[1]);
      expect([await p.money(), await p.history()]).toEqual([left, 1]);
    }, 60_000);

    it("the only payment voided: 0.00 paid, 100.00 due; voided again, nothing moves", async () => {
      const p = await paidBy("only", [100]);
      await p.voidIt(p.ids[0]);
      const open = await p.money();
      expect(open).toMatchObject({ paid: 0, due: 100, stamped: false });
      expect(["SENT", "OVERDUE"]).toContain(open.status);
      await p.voidIt(p.ids[0]);
      expect([await p.money(), await p.history()]).toEqual([open, 1]);
    }, 60_000);

    it("130.00 is refused as on a paid sale, and nothing moves", async () => {
      const p = await paidBy("up", [100]);
      const refused = await p.s.refused(() => p.save({ amount: 130 }));
      expect(refused).toMatchObject({ status: 400 });
      expect([await p.money(), await p.history()]).toEqual([
        { ...PAID, stamped: false }, // the seed has no stamp, and nothing wrote one
        0,
      ]);
    }, 60_000);
  });
});
