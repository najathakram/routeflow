/**
 * W-1899 PR W1899-1 (panel decision 2026-12-10, D1 and red teams 1 and 2): a staff void of money that never arrived takes
 * back the credit the receipt kept, and reopens the invoices that credit paid (the bounce's rule, one module), against
 * real Postgres. Run with `npm run local:test:db` or `RUN_DB_SPECS=1` on an `rf_dbspec_*` database.
 *
 * Fixture (testing/kept-credit-db-fixture.ts): a cash receipt of 150 pays invoice A (owes 100) and keeps 50 as credit.
 * SAFETY: throwaway `qa-w1899-*` tenants only; afterAll deletes what it made.
 */
import { randomUUID } from "crypto";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import {
  body,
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
import { recordRefund } from "../refunds/refund-writer";
import { fetchAccrualNetSales, fetchAccrualNetSalesByCustomer } from "../common/invoiced-sales";
import { roundMoney } from "@routeflow/pricing";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { TILL_ADMIN } from "../testing/till-user";
import { KEPT_CREDIT_UNDO_MAX_USES } from "./kept-credit-undo";
import { AfterCommit } from "../common/after-commit";
import { buildDbPaymentServices } from "../common/testing/payment-db-harness";

// eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-1899 a staff void of a receipt that kept credit — real Postgres", () => {
  let tenantCtx: TenantContextService;
  let prisma: PrismaService;
  let invoices: InvoicesService;
  const tenantIds: string[] = [];
  const commissionSync = jest.fn().mockResolvedValue(undefined);

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    invoices = await buildInvoicesService(prisma, tenantCtx, commissionSync);
  });
  beforeEach(() => commissionSync.mockClear());

  afterAll(async () => {
    for (const id of tenantIds) await cleanupTenant(prisma, id).catch(() => undefined);
    await prisma?.$disconnect();
    await _resetLockPoolForTests();
  });

  const seed = (label: string, opts?: Parameters<typeof seedKeptCredit>[2]) =>
    seedKeptCredit({ prisma, tenantCtx, invoices, tenantIds, commissionSync }, label, opts);

  /** The reason the one `payment.voided` row of a payment carries. */
  const voidReason = async (s: KeptCreditSeed, paymentId: string) => {
    const rows = await prisma.auditLog.findMany({
      where: { tenantId: s.tenantId, action: "payment.voided", entityId: paymentId },
    });
    return rows.map((r) => (r.meta as any)?.reason ?? null);
  };

  it("a STAFF_VOID of a receipt whose kept credit was spent reopens the invoice it paid", async () => {
    const s = await seed("spent");
    await s.applyCredit(s.invB.id, 50);
    expect(n((await s.ap()).balance)).toBe(0);
    const result: any = await s.voidRow(s.invA, s.rowA, "STAFF_VOID");
    expect(await s.owes()).toBe(150);
    const use = await s.useOn(s.invB.id);
    expect(use?.status).toBe("VOID");
    expect(await voidReason(s, use!.id)).toEqual(["SOURCE_VOIDED"]);
    expect(await voidReason(s, s.rowA.id)).toEqual(["STAFF_VOID"]);
    // K2a: the COLUMN carries the same reason, on the use and on the receipt itself
    expect((await s.pay(use!.id)).voidReason).toBe("SOURCE_VOIDED");
    expect((await s.pay(s.rowA.id)).voidReason).toBe("STAFF_VOID");
    const advance = await s.ap();
    expect(n(advance.balance)).toBe(0);
    expect(advance.reference).toMatch(/:REVERSED$/);
    expect(advance.notes).toMatch(/payment voided as never received \(payment /);
    expect((await s.inv(s.invB.id)).status).toBe("SENT");
    expect(result.voidedUseIds).toEqual([use!.id]);
  }, 60_000);

  it("partly spent: 30 used, 20 left", async () => {
    const s = await seed("partly", { receipt: 150 });
    await s.applyCredit(s.invB.id, 30);
    await s.voidRow(s.invA, s.rowA, "STAFF_VOID");
    // B reopens in full (50) and A owes 100: the 20 left is taken back, never kept for the customer.
    expect({ owes: await s.owes(), balance: n((await s.ap()).balance) }).toEqual({
      owes: 150,
      balance: 0,
    });
  }, 60_000);

  // W-1900: the order cut leaves the same shape (the receipt row lowered, the excess kept as a sourced advance), so the
  // seeded receipt is lowered here by hand: the row and its invoice to 80.00, the advance 20.00 stays on the row.
  it("W-1900: a void of the cut row as never arrived, after its credit paid B, reopens B", async () => {
    const s = await seed("cutvoid", { receipt: 120 });
    await prisma.invoicePayment.update({ where: { id: s.rowA.id }, data: { amount: 80 } });
    await prisma.invoice.update({ where: { id: s.invA.id }, data: { total: 80, subtotal: 80 } });
    await s.applyCredit(s.invB.id, 20);
    expect(await s.owes()).toBe(30); // B owes 50 less the 20.00 credit
    await s.voidRow(s.invA, s.rowA, "STAFF_VOID");
    expect((await s.inv(s.invB.id)).status).toBe("SENT"); // B reopened: owes 50.00
    expect((await s.useOn(s.invB.id))?.status).toBe("VOID");
    expect(await s.owes()).toBe(130); // A owes its 80.00 again, B 50.00
    expect(n((await s.ap()).balance)).toBe(0); // the credit is gone
  }, 60_000);

  it("W-1900: a void of a group whose second row a cut lowered reverses both advances", async () => {
    const s = await seed("cutgroup", { receipt: 150, extraLeg: { total: 30, amount: 30 } }); // rows 100 + 30, kept 20 on row A
    await prisma.invoicePayment.update({ where: { id: s.rowC!.id }, data: { amount: 25 } });
    await prisma.invoice.update({ where: { id: s.invC!.id }, data: { total: 25, subtotal: 25 } });
    const second = await prisma.advancePayment.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customer.id,
        amount: 5,
        balance: 5,
        method: "CASH",
        receivedAt: new Date("2026-11-20T15:00:00Z"),
        sourcePaymentId: s.rowC!.id,
      },
    });
    await s.voidRow(s.invA, s.rowA, "STAFF_VOID");
    expect(n((await s.ap()).balance)).toBe(0);
    expect(
      n((await prisma.advancePayment.findUniqueOrThrow({ where: { id: second.id } })).balance),
    ).toBe(0);
    const left = await prisma.advancePayment.findMany({ where: { customerId: s.customer.id } });
    expect(left.reduce((t, a) => t + n(a.balance), 0)).toBe(0); // credit 0.00
  }, 60_000);

  it("a leg voided as MISAPPLIED leaves the credit's uses paid", async () => {
    const s = await seed("misapplied", { receipt: 160, extraLeg: { total: 30, amount: 30 } });
    await s.applyCredit(s.invB.id, 30);
    await s.voidRow(s.invC!, s.rowC!, "MISAPPLIED");
    expect(await voidReason(s, s.rowC!.id)).toEqual(["MISAPPLIED"]);
    expect((await s.inv(s.invB.id)).status).toBe("PARTIAL");
    expect((await s.useOn(s.invB.id))?.status).toBe("PAID");
    expect((await s.ap()).reference ?? "").not.toMatch(/:REVERSED$/);
    // B still owes its 20 and C owes its 30; the 30 of credit stays spent on B.
    expect(await s.owes()).toBe(50);
  }, 60_000);

  it.each(["source leg", "other leg", "single row"])(
    "W-1503 K2b: the %s voided as MISAPPLIED keeps the credit spendable",
    async (leg) => {
      const single = leg === "single row";
      const s = await seed(
        `mis-${leg.slice(0, 2)}`,
        single ? {} : { receipt: 180, extraLeg: { total: 30, amount: 30 } },
      );
      const [inv, row] = leg === "other leg" ? [s.invC!, s.rowC!] : [s.invA, s.rowA];
      expect(await s.voidRow(inv, row, "MISAPPLIED")).toMatchObject({ reason: "MISAPPLIED" });
      expect((await s.pay(row.id)).voidReason).toBe("MISAPPLIED");
      await s.applyCredit(s.invB.id, 50);
      expect((await s.inv(s.invB.id)).status).toBe("PAID");
      expect(n((await s.ap()).balance)).toBe(0);
    },
    60_000,
  );

  it("W-1503 K2b: a cleared check voided as MISAPPLIED keeps the credit spendable", async () => {
    const s = await seed("mis-cleared");
    await prisma.invoicePayment.update({
      where: { id: s.rowA.id },
      data: { method: "CHECK", checkStatus: "CLEARED" },
    });
    expect(await s.voidRow(s.invA, s.rowA, "MISAPPLIED")).toMatchObject({ reason: "MISAPPLIED" });
    await s.applyCredit(s.invB.id, 50);
    expect((await s.inv(s.invB.id)).status).toBe("PAID");
  }, 60_000);

  // PaymentStatus has no failed or refunded value: DRAFT and PENDING are every live state that is not confirmed.
  // A check is PAID as soon as it is recorded, so MISAPPLIED on one the bank has not cleared is refused and nothing is written.
  it.each([
    ["recorded", "RECORDED"],
    ["deposited", "DEPOSITED"],
    ["stateless", null],
  ] as const)(
    "W-1503 K2b: a %s check voided as MISAPPLIED is refused with 409 and nothing changes",
    async (label, checkStatus) => {
      const s = await seed(`mis-uncleared-${label}`);
      await prisma.invoicePayment.update({
        where: { id: s.rowA.id },
        data: { method: "CHECK", checkStatus },
      });
      expect(await s.refused(() => s.voidRow(s.invA, s.rowA, "MISAPPLIED"))).toMatchObject({
        status: 409,
        response: {
          message: "This check hasn't cleared yet. Mark it cleared, or void it as a staff void.",
        },
      });
      const row = await s.pay(s.rowA.id);
      expect(row.status).toBe("PAID");
      expect(row.voidReason).toBeNull();
      expect(
        await prisma.auditLog.count({
          where: { tenantId: s.tenantId, action: "payment.voided", entityId: s.rowA.id },
        }),
      ).toBe(0);
      expect(n((await s.ap()).balance)).toBe(50);
    },
    60_000,
  );

  it.each([
    ["PENDING payment", { status: "PENDING" }],
    ["DRAFT payment", { status: "DRAFT" }],
  ] as const)(
    "W-1503 K2b: a %s voided with MISAPPLIED sent is stored as a plain void, says so, and its credit stays frozen",
    async (label, data) => {
      const s = await seed(`mis-${label.replace(/ /g, "-").toLowerCase()}`);
      await prisma.invoicePayment.update({ where: { id: s.rowA.id }, data });
      expect(await s.voidRow(s.invA, s.rowA, "MISAPPLIED")).toMatchObject({ reason: "STAFF_VOID" });
      expect((await s.pay(s.rowA.id)).voidReason).toBe("STAFF_VOID");
      const log = await prisma.auditLog.findFirstOrThrow({
        where: { tenantId: s.tenantId, action: "payment.voided", entityId: s.rowA.id },
      });
      expect(log.meta).toMatchObject({
        reason: "STAFF_VOID",
        extra: { requestedReason: "MISAPPLIED" },
      });
      expect(await s.refused(() => s.applyCredit(s.invB.id, 50))).toMatchObject({
        status: 400,
        response: { code: "ADVANCE_NOT_AVAILABLE" },
      });
      expect(n((await s.ap()).balance)).toBe(50);
    },
    60_000,
  );

  it.each([
    ["PAID", "MISAPPLIED"],
    ["PENDING", "STAFF_VOID"],
  ] as const)(
    "W-1503 K2b: deleting a %s payment as MISAPPLIED stores %s, by the same rule as a void",
    async (status, stored) => {
      const s = await seed(`mis-delete-${status.toLowerCase()}`);
      if (status !== "PAID")
        await prisma.invoicePayment.update({ where: { id: s.rowA.id }, data: { status } });
      await s.asTenant(() =>
        invoices.deletePayment(s.invA.id, s.rowA.id, TILL_ADMIN as any, body("MISAPPLIED")),
      );
      expect((await s.pay(s.rowA.id)).voidReason).toBe(stored);
    },
    60_000,
  );

  it("W-1503 K2b: a check that cleared and then bounced cannot be voided as MISAPPLIED; its credit stays frozen", async () => {
    const s = await seed("mis-bounced");
    await prisma.invoicePayment.update({
      where: { id: s.rowA.id },
      data: { method: "CHECK", checkStatus: "CLEARED" },
    });
    const at = { where: { id: s.rowA.id } };
    await prisma.invoicePayment.update({
      ...at,
      data: {
        status: "VOID",
        checkStatus: "BOUNCED",
        voidReason: "BOUNCED",
        bouncedAt: new Date(),
      },
    });
    expect(await s.refused(() => s.voidRow(s.invA, s.rowA, "MISAPPLIED"))).toMatchObject({
      status: 400,
    });
    expect((await s.pay(s.rowA.id)).voidReason).toBe("BOUNCED");
    expect(await s.refused(() => s.applyCredit(s.invB.id, 50))).toMatchObject({
      response: { code: "ADVANCE_NOT_AVAILABLE" },
    });
  }, 60_000);

  it("a confirmed row whose receipt kept credit, voided with no reason, is refused", async () => {
    const s = await seed("noreason");
    await s.applyCredit(s.invB.id, 50);
    const refused = await s.refused(() => s.voidRow(s.invA, s.rowA));
    expect(refused).toMatchObject({
      status: 409,
      response: { code: "VOID_REASON_REQUIRED", impact: { useCount: 1 } },
    });
    // The phone sends no reason, so the sentence sends its user to the web (owner box 1).
    expect((refused!.response as any).message).toMatch(/\$50\.00 of credit.*on the web/);
    expect((await s.pay(s.rowA.id)).status).toBe("PAID");
    expect((await s.useOn(s.invB.id))?.status).toBe("PAID");
  }, 60_000);

  it("a use on a WRITTEN_OFF invoice is left and listed", async () => {
    const s = await seed("writtenoff");
    await s.applyCredit(s.invB.id, 30);
    await prisma.invoice.update({ where: { id: s.invB.id }, data: { status: "WRITTEN_OFF" } });
    const use = await s.useOn(s.invB.id);
    const result: any = await s.voidRow(s.invA, s.rowA, "STAFF_VOID");
    expect(result.skippedUseIds).toEqual([use!.id]);
    expect((await s.useOn(s.invB.id))?.status).toBe("PAID");
    expect(n((await s.ap()).balance)).toBe(0);
  }, 60_000);

  it("the undo appends one commission clawback on the reopened invoice", async () => {
    const s = await seed("commission");
    await s.applyCredit(s.invB.id, 50);
    commissionSync.mockClear();
    await s.voidRow(s.invA, s.rowA, "STAFF_VOID");
    // The one commission hook the void runs for a reopened invoice (a real clawback needs a claimed accrual).
    const onB = commissionSync.mock.calls.filter((c) => c[0] === s.invB.id);
    expect(onB).toHaveLength(1);
  }, 60_000);

  it("an advance whose balance does not match its uses refuses a STAFF_VOID", async () => {
    const s = await seed("unreconciled");
    await prisma.advancePayment.update({ where: { id: s.advance!.id }, data: { balance: 0 } });
    const refused = await s.refused(() => s.voidRow(s.invA, s.rowA, "STAFF_VOID"));
    expect(refused).toMatchObject({
      status: 409,
      response: { code: "KEPT_CREDIT_UNRECONCILED", expectedCredit: 50, foundCredit: 0 },
    });
    // Both figures in the sentence, then one plain next step (decision red 1(b), owner box 2).
    const message = (refused!.response as any).message as string;
    expect(message).toContain("$50.00");
    expect(message).toContain("$0.00");
    expect(message).toMatch(/Nothing was changed\. Check the customer's credit and refunds/);
    expect((await s.pay(s.rowA.id)).status).toBe("PAID");
    expect(await s.owes()).toBe(50);
  }, 60_000);

  it("W-2102: a kept credit partly paid out in cash: the STAFF_VOID goes through and bills the payout, never as a sale", async () => {
    const s = await seed("refunded");
    try {
      await tenantCtx.run(s.tenantId, () =>
        recordRefund(prisma, {
          tenantId: s.tenantId,
          customerId: s.customer.id,
          sourceKind: "ADVANCE",
          sourceId: s.advance!.id,
          amount: 20,
          tender: "CASH",
          reason: "Customer asked for the kept credit back",
          registerKey: null,
          idempotencyKey: randomUUID(),
          requestedById: "user-admin",
          threshold: 0,
          selfApprove: true,
        }),
      );
      expect(n((await s.ap()).balance)).toBe(30);
      const window = { gte: new Date("2020-01-01"), lte: new Date("2100-01-01") };
      const net = async () => {
        const db = prisma.forTenant();
        const total = (await fetchAccrualNetSales(db, s.tenantId, window)).net;
        const byCustomer = await fetchAccrualNetSalesByCustomer(db, s.tenantId, window);
        return [total, byCustomer.get(s.customer.id)?.net];
      };
      const [sales, owed] = [await s.asTenant(net), await s.owes()];
      expect(sales).toEqual([150, 150]); // invoices A (100) and B (50)
      const result: any = await s.voidRow(s.invA, s.rowA, "STAFF_VOID");
      expect(result.paidBack).toMatchObject({ amount: 20 });
      expect((await s.pay(s.rowA.id)).status).toBe("VOID");
      expect(n((await s.ap()).balance)).toBe(0);
      expect((await s.ap()).reference ?? "").toMatch(/:REVERSED$/);
      const charge = await s.inv(result.paidBack.invoice.id);
      expect(charge).toMatchObject({ status: "SENT", feeForPaymentId: `paid-back:${s.rowA.id}` });
      expect(n(charge.total)).toBe(20);
      expect(roundMoney((await s.owes()) - owed)).toBe(120); // A's 100 and the 20 that left in cash
      // The NULL leg: every other invoice holds a null feeForPaymentId, and must stay in the figures.
      expect(await s.asTenant(net)).toEqual(sales);
    } finally {
      await prisma.$executeRaw`DELETE FROM "CustomerRefund" WHERE "tenantId" = ${s.tenantId}`;
    }
  }, 60_000);

  it("a refusal raised after the undo voided uses rolls everything back (door advance already spent)", async () => {
    const s = await seed("rollback");
    const route = await prisma.route.create({ data: { tenantId: s.tenantId, name: "w1899 rb" } });
    const stop = await prisma.routeStop.create({
      data: { tenantId: s.tenantId, routeId: route.id, customerId: s.customer.id, stopNumber: 1 },
    });
    const run = await prisma.routeRun.create({
      data: {
        tenantId: s.tenantId,
        routeId: route.id,
        scheduledDate: new Date("2026-11-20T12:00:00Z"),
      },
    });
    const runStop = await prisma.routeRunStop.create({
      data: { tenantId: s.tenantId, routeRunId: run.id, routeStopId: stop.id, stopNumber: 1 },
    });
    const order = await prisma.order.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customer.id,
        status: "DELIVERED" as any,
        total: 100,
        routeRunId: run.id,
        routeRunStopId: runStop.id,
      } as any,
    });
    await prisma.invoice.update({ where: { id: s.invA.id }, data: { orderId: order.id } });
    // The stop's door advance was already spent (balance below amount): reversing it is refused.
    const runAdvance = await prisma.advancePayment.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customer.id,
        amount: 20,
        balance: 10,
        method: "CASH",
        reference: `RUN:${run.id}:STOP:${runStop.id}`,
        receivedAt: new Date("2026-11-20T18:00:00Z"),
      } as any,
    });
    await s.applyCredit(s.invB.id, 50);
    const snapshot = async () => ({
      rowA: (await s.pay(s.rowA.id)).status,
      useB: (await s.useOn(s.invB.id))?.status,
      invB: (await s.inv(s.invB.id)).status,
      kept: { ...(await s.ap()) },
      run: await prisma.advancePayment.findUniqueOrThrow({ where: { id: runAdvance.id } }),
      audits: await prisma.auditLog.count({ where: { tenantId: s.tenantId } }),
      owes: await s.owes(),
    });
    const before = await snapshot();
    const refused = await s.refused(() => s.voidRow(s.invA, s.rowA, "STAFF_VOID"));
    expect(refused).toMatchObject({
      status: 400,
      response: { code: "RUN_ADVANCE_ALREADY_APPLIED" },
    });
    // The use was voided inside the transaction before the refusal; all of it came back.
    expect(await snapshot()).toEqual(before);
    expect((await s.useOn(s.invB.id))?.status).toBe("PAID");
  }, 60_000);

  /** `count` live uses of 0.01 on `count` open invoices, written straight (the cap tests need many). */
  async function seedUses(s: KeptCreditSeed, count: number) {
    await prisma.advancePayment.update({
      where: { id: s.advance!.id },
      data: { amount: count / 100, balance: 0 },
    });
    const tenantId = s.tenantId;
    const stamp = Date.now();
    await prisma.invoice.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        tenantId,
        customerId: s.customer.id,
        invoiceNumber: `INV-W1899-CAP-${stamp}-${i}`,
        status: "PAID" as any,
        subtotal: 0.01,
        total: 0.01,
      })),
    });
    const rows = await prisma.invoice.findMany({
      where: { tenantId, invoiceNumber: { startsWith: `INV-W1899-CAP-${stamp}-` } },
      select: { id: true },
    });
    await prisma.invoicePayment.createMany({
      data: rows.map((r) => ({
        tenantId,
        invoiceId: r.id,
        amount: 0.01,
        method: "ADVANCE" as any,
        advancePaymentId: s.advance!.id,
        paidAt: new Date("2026-11-21T15:00:00Z"),
        status: "PAID" as any,
      })),
    });
  }

  it("one use above the cap is a coded refusal", async () => {
    const s = await seed("toowide");
    await seedUses(s, KEPT_CREDIT_UNDO_MAX_USES + 1);
    const refused = await s.refused(() => s.voidRow(s.invA, s.rowA, "STAFF_VOID"));
    expect(refused).toMatchObject({
      status: 409,
      response: { code: "KEPT_CREDIT_TOO_WIDE", useCount: KEPT_CREDIT_UNDO_MAX_USES + 1 },
    });
    // The count is uses, not invoices: say "used N times".
    expect((refused!.response as any).message).toContain(
      `used ${KEPT_CREDIT_UNDO_MAX_USES + 1} times`,
    );
    expect((await s.pay(s.rowA.id)).status).toBe("PAID");
  }, 120_000);

  it("a void at the cap commits inside the budget", async () => {
    const s = await seed("atcap");
    await seedUses(s, KEPT_CREDIT_UNDO_MAX_USES);
    const t0 = Date.now();
    const result: any = await s.voidRow(s.invA, s.rowA, "STAFF_VOID");
    const ms = Date.now() - t0;
    expect(result.voidedUseIds).toHaveLength(KEPT_CREDIT_UNDO_MAX_USES);
    // K2a: every use carries SOURCE_VOIDED in the column, not only the first
    const reasons = await prisma.invoicePayment.findMany({
      where: { id: { in: result.voidedUseIds } },
      select: { voidReason: true },
    });
    expect(new Set(reasons.map((r) => r.voidReason))).toEqual(new Set(["SOURCE_VOIDED"]));
    expect(reasons).toHaveLength(KEPT_CREDIT_UNDO_MAX_USES);
    expect(ms).toBeLessThan(7_500); // half of the 15 s transaction budget
  }, 120_000);

  it("GET void-impact names what will reopen", async () => {
    const s = await seed("impact");
    await s.applyCredit(s.invB.id, 50);
    const impact: any = await s.asTenant(() =>
      (invoices as any).getPaymentVoidImpact(s.invA.id, s.rowA.id, TILL_ADMIN),
    );
    expect(impact).toMatchObject({
      reasonRequired: true,
      useCount: 1,
      invoiceCount: 1,
      credit: 50,
      unspent: 0,
      tooWide: false,
      reconciled: true,
    });
    expect(impact.receiptLegs).toEqual([
      expect.objectContaining({ invoiceId: s.invA.id, amount: 100 }),
    ]);
    // read-only: nothing moved
    expect((await s.pay(s.rowA.id)).status).toBe("PAID");
  }, 60_000);

  it("no kept credit: a plain void as today, the reason recorded, no refusal", async () => {
    const s = await seed("plain", { receipt: 100 });
    await s.voidRow(s.invA, s.rowA);
    expect((await s.pay(s.rowA.id)).status).toBe("VOID");
    expect(await voidReason(s, s.rowA.id)).toEqual(["STAFF_VOID"]);
  }, 60_000);
  /**
   * W-1899 PR W1899-2 (panel decision D2): a driver's door collection links its over-collection to its first row, so the
   * staff void's undo (and the stop rule's run reversal) treat it by its own rows. Every case drives the advance through
   * the REAL writer (`recordDeliveryPaymentInTx`): a hand-seeded advance that already carried `sourcePaymentId` would pass
   * on the old code and prove nothing. The one hand-seeded row, an advance written before the link existed (unlinked, the
   * same `RUN:` reference), is the thing the run reversal must still reverse; it is red on old code because the old
   * lookup reversed it AND the linked one (count 2).
   */
  describe("W1899-2: a door collection's over-collection", () => {
    const doorTenants: string[] = [];
    afterAll(async () => {
      for (const id of doorTenants)
        await prisma.paymentCounter.deleteMany({ where: { id } }).catch(() => undefined);
    });

    /** One customer, one run stop with one delivered order and its open invoice X (owes 100); Z (owes 20) is off the stop. */
    async function seedDoor(label: string) {
      const slug = assertTestTenant(
        `qa-w1899-door-${randomUUID().slice(0, 8)}-${label}`,
        "kept-credit",
      );
      const tenant = await prisma.tenant.create({ data: { slug, name: `W1899 ${slug}` } });
      tenantIds.push(tenant.id);
      doorTenants.push(tenant.id);
      const tenantId = tenant.id;
      const buyer = await prisma.user.create({
        data: {
          email: `w1899-door-${tenantId}@example.invalid`,
          username: `w1899-door-${tenantId}`,
          role: "CUSTOMER",
          tenantId,
        },
      });
      const customer = await prisma.customer.create({
        data: { userId: buyer.id, businessName: "acme-door", contactName: "acme-door", tenantId },
      });
      const route = await prisma.route.create({ data: { tenantId, name: "w1899 door" } });
      const routeStop = await prisma.routeStop.create({
        data: { tenantId, routeId: route.id, customerId: customer.id, stopNumber: 1 },
      });
      const run = await prisma.routeRun.create({
        data: { tenantId, routeId: route.id, scheduledDate: new Date("2026-11-20T12:00:00Z") },
      });
      const runStop = await prisma.routeRunStop.create({
        data: {
          tenantId,
          routeRunId: run.id,
          routeStopId: routeStop.id,
          customerId: customer.id,
          stopNumber: 1,
        },
      });
      const order = await prisma.order.create({
        data: {
          tenantId,
          customerId: customer.id,
          status: "DELIVERED" as any,
          fulfillPath: "ROUTE" as any,
          subtotal: 100,
          tax: 0,
          total: 100,
          routeRunId: run.id,
          routeRunStopId: runStop.id,
        } as any,
      });
      const invoice = (total: number, extra: Record<string, unknown> = {}) =>
        prisma.invoice.create({
          data: {
            tenantId,
            customerId: customer.id,
            invoiceNumber: `INV-W1899-D-${randomUUID().slice(0, 8)}`,
            status: "SENT" as any,
            subtotal: total,
            total,
            ...extra,
          },
        });
      const invX = await invoice(100, { orderId: order.id });
      const invZ = await invoice(20);
      const asTenant = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
      const stop = { runId: run.id, stopId: runStop.id };
      const reference = `RUN:${run.id}:STOP:${runStop.id}`;
      /** The real writer: the driver collects `amount` cash at the stop (X owes 100). */
      const collect = (amount: number) =>
        asTenant(() =>
          prisma.tenantTransaction((tx: any) =>
            invoices.recordDeliveryPaymentInTx(
              tx,
              new AfterCommit(),
              [order.id],
              amount,
              "CASH",
              null,
              null,
              TEST_RECORDER,
              stop,
            ),
          ),
        );
      const applyCredit = (advanceId: string, invoiceId: string, amount: number) =>
        asTenant(() =>
          buildDbPaymentServices(prisma).customers.applyAdvancePaymentToInvoice(
            advanceId,
            { invoiceId, amount },
            customer.id,
            TEST_RECORDER,
          ),
        );
      const owes = async (invoiceId: string) => {
        const inv = await prisma.invoice.findUniqueOrThrow({
          where: { id: invoiceId },
          include: { payments: { where: { status: "PAID" } } },
        });
        return Number(inv.total) - inv.payments.reduce((t, p) => t + Number(p.amount), 0);
      };
      const advance = (id: string) => prisma.advancePayment.findUniqueOrThrow({ where: { id } });
      return {
        tenantId,
        customer,
        invX,
        invZ,
        stop,
        reference,
        asTenant,
        collect,
        applyCredit,
        owes,
        advance,
      };
    }

    it("void of a stop's only door row whose linked over-collection was spent reopens the use", async () => {
      const s = await seedDoor("spent");
      const door = await s.collect(120); // X 100 paid, 20 over-collected and booked as a linked advance
      expect(door).toMatchObject({ applied: 100, excess: 20 });
      expect(door.paymentIds).toHaveLength(1);
      await s.applyCredit(door.advancePaymentId!, s.invZ.id, 20); // the 20 pays Z
      expect(await s.owes(s.invZ.id)).toBe(0);
      const result: any = await s.asTenant(() =>
        invoices.voidPayment(
          s.invX.id,
          door.paymentIds[0],
          TILL_ADMIN as any,
          {
            reason: "STAFF_VOID",
          } as any,
        ),
      );
      // Old code: 400 RUN_ADVANCE_ALREADY_APPLIED (the unlinked advance was spent). Now the undo reopens Z's use, takes the
      // credit back and voids the door row: the customer owes 100 on X and 20 on Z.
      expect(result.voidedUseIds).toHaveLength(1);
      expect({ x: await s.owes(s.invX.id), z: await s.owes(s.invZ.id) }).toEqual({ x: 100, z: 20 });
      const advance = await s.advance(door.advancePaymentId!);
      expect(Number(advance.balance)).toBe(0);
      expect(advance.reference).toBe(`${s.reference}:REVERSED`);
    }, 60_000);

    it("the run reversal on a stop with one linked and one unlinked advance reverses only the unlinked one", async () => {
      const s = await seedDoor("mixed");
      const door = await s.collect(120); // linked advance of 20 (the real writer)
      const old = await prisma.advancePayment.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customer.id,
          amount: 15,
          balance: 15,
          method: "CASH",
          reference: s.reference, // an advance written before the link existed: same reference, no source row
          receivedAt: new Date("2026-11-20T18:00:00Z"),
        } as any,
      });
      const reversed = await s.asTenant(() =>
        prisma.tenantTransaction((tx: any) =>
          invoices.reverseRunAdvancesInTx(tx, {
            runId: s.stop.runId,
            stopId: s.stop.stopId,
            reason: "door payments voided",
          }),
        ),
      );
      expect(reversed).toBe(1); // old code: 2
      expect(Number((await s.advance(old.id)).balance)).toBe(0);
      expect((await s.advance(old.id)).reference).toBe(`${s.reference}:REVERSED`);
      const linked = await s.advance(door.advancePaymentId!);
      expect({ balance: Number(linked.balance), reference: linked.reference }).toEqual({
        balance: 20,
        reference: s.reference,
      });
    }, 60_000);
  });
});
