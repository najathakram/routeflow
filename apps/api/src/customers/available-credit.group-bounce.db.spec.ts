/**
 * W-1473 C1: an advance made from a payment GROUP's excess is spendable only while EVERY row of that group is PAID.
 *
 * The office multi-invoice save writes one InvoicePayment row per invoice under one `paymentGroupId`, and the excess
 * becomes an AdvancePayment whose `sourcePaymentId` is the group's FIRST row only. The read rule (`isAdvanceAvailable`)
 * looked at that one row, so a bounced check on any OTHER row of the group left the excess spendable (NEW-5).
 *
 * The bounce is seeded as the columns `setCheckStatus` writes on the bounced row (status VOID, checkStatus BOUNCED,
 * bouncedAt); the other rows of the group are untouched by it. The readers run for real on a tenant-scoped client:
 * the apply list (`getAdvancePayments`), the staff history flag (`getAdvancePaymentHistory`), the statement total
 * (`loadAvailableCredit`), the payments-tile filter (`filterAvailableAdvances`) and the apply write
 * (`applyAdvancePaymentToInvoice`, refused with ADVANCE_NOT_AVAILABLE and writing nothing).
 *
 * Runs only in the DB lane (RUN_DB_SPECS and a local DATABASE_URL). Every tenant is a throwaway `qa-c1grp-*` slug
 * approved by `assertTestTenant`, deleted in `afterAll`. Dummy data only.
 */

jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { BadRequestException } from "@nestjs/common";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { randomUUID } from "crypto";
import type { PaymentStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  buildDbPaymentServices,
  createPaymentSeeder,
  invoiceMoney,
} from "../common/testing/payment-db-harness";
import { filterAvailableAdvances, loadAvailableCredit } from "./available-credit";

describeDb("W-1473 C1: a group's excess is credit only while the whole group is PAID", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let seed: ReturnType<typeof createPaymentSeeder>;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "c1grp", "available-credit.group-bounce.db.spec.ts");
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of seed?.tenantIds ?? []) {
      const where = { where: { tenantId } };
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.advancePayment.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenantConfig.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /**
   * One $500 check saved across two invoices: row 1 pays invoice A $300, row 2 pays invoice B $100, one group id, and
   * the $100 excess is an advance sourced to row 1 (the group's first row). Invoice C ($100, SENT) is where a spend
   * would land.
   */
  async function checkGroup(label: string, status: PaymentStatus = "PAID", groupId = randomUUID()) {
    const tenantId = await seed.tenant(label);
    const customerId = await seed.customer(tenantId);
    const invA = await seed.invoice(tenantId, customerId, 300, {
      status: status === "PAID" ? "PAID" : "SENT",
    });
    const invB = await seed.invoice(tenantId, customerId, 100, {
      status: status === "PAID" ? "PAID" : "SENT",
    });
    const invC = await seed.invoice(tenantId, customerId, 100);
    const row = (invoiceId: string, amount: number) =>
      prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId,
          amount,
          method: "CHECK",
          status,
          checkStatus: "DEPOSITED",
          paymentGroupId: groupId,
        },
      });
    const row1 = await row(invA, 300);
    const row2 = await row(invB, 100);
    const advance = await prisma.advancePayment.create({
      data: {
        tenantId,
        customerId,
        amount: 100,
        balance: 100,
        method: "CHECK",
        sourcePaymentId: row1.id,
      },
    });
    return {
      tenantId,
      customerId,
      invC,
      row1: row1.id,
      row2: row2.id,
      groupId,
      advanceId: advance.id,
    };
  }

  /** What `setCheckStatus` writes on the bounced row (its compare-and-swap); nothing else in the group moves. */
  async function bounce(paymentId: string) {
    await prisma.invoicePayment.update({
      where: { id: paymentId },
      data: { status: "VOID", checkStatus: "BOUNCED", bouncedAt: new Date() },
    });
  }

  /** Every reader's answer for this customer's one advance. */
  async function readers(w: { tenantId: string; customerId: string; advanceId: string }) {
    const { customers } = buildDbPaymentServices(prisma);
    return tenantCtx.run(w.tenantId, async () => {
      const db = prisma.forTenant();
      const ap = await db.advancePayment.findUniqueOrThrow({ where: { id: w.advanceId } });
      const list = await customers.getAdvancePayments(w.customerId);
      const history: any[] = await (customers as any).getAdvancePaymentHistory(w.customerId);
      const credit = await loadAvailableCredit(db as any, w.customerId);
      const tile = await filterAvailableAdvances(db as any, [ap]);
      return {
        applyList: list.map((a: any) => a.id),
        historyAvailable: history.find((h) => h.id === w.advanceId)?.available,
        statementAdvances: credit.advances,
        tile: tile.map((a: any) => a.id),
      };
    });
  }

  const spendable = (advanceId: string) => ({
    applyList: [advanceId],
    historyAvailable: true,
    statementAdvances: 100,
    tile: [advanceId],
  });
  const notSpendable = {
    applyList: [],
    historyAvailable: false,
    statementAdvances: 0,
    tile: [],
  };

  it("guard: a fully PAID group's $100 excess is credit on every reader", async () => {
    const w = await checkGroup("paid");
    expect(await readers(w)).toEqual(spendable(w.advanceId));
  });

  it("bouncing row 2 (not the advance's source row) makes the excess not spendable on every reader", async () => {
    const w = await checkGroup("bounce2");
    await bounce(w.row2);
    expect(await readers(w)).toEqual(notSpendable);
  });

  it("bouncing row 2: the apply write is refused ADVANCE_NOT_AVAILABLE and writes nothing", async () => {
    const w = await checkGroup("apply2");
    await bounce(w.row2);
    const { customers } = buildDbPaymentServices(prisma);

    const caught: any = await tenantCtx
      .run(w.tenantId, () =>
        customers.applyAdvancePaymentToInvoice(
          w.advanceId,
          { invoiceId: w.invC },
          w.customerId,
          TEST_RECORDER,
        ),
      )
      .catch((e: unknown) => e);

    expect(caught).toBeInstanceOf(BadRequestException);
    expect(caught.getResponse()).toEqual(
      expect.objectContaining({ code: API_ERROR_CODES.ADVANCE_NOT_AVAILABLE }),
    );
    expect(await invoiceMoney(prisma, w.invC)).toEqual({
      status: "SENT",
      paid: 0,
      rows: 0,
      amounts: [],
    });
    const ap = await prisma.advancePayment.findUniqueOrThrow({ where: { id: w.advanceId } });
    expect(Number(ap.balance)).toBe(100);
  });

  it("a plain void of row 2 (no bounce) also makes the excess not spendable on every reader", async () => {
    const w = await checkGroup("void2");
    await prisma.invoicePayment.update({ where: { id: w.row2 }, data: { status: "VOID" } });
    expect(await readers(w)).toEqual(notSpendable);
  });

  it("a row of the group still PENDING makes the excess not spendable", async () => {
    const w = await checkGroup("pending2");
    await prisma.invoicePayment.update({ where: { id: w.row2 }, data: { status: "PENDING" } });
    expect(await readers(w)).toEqual(notSpendable);
  });

  it("guard: bouncing row 1 (the source row) makes the excess not spendable", async () => {
    const w = await checkGroup("bounce1");
    await bounce(w.row1);
    expect(await readers(w)).toEqual(notSpendable);
  });

  it("guard (B1385): a DRAFT group's excess stays not spendable", async () => {
    const w = await checkGroup("draft", "DRAFT");
    expect(await readers(w)).toEqual(notSpendable);
  });

  it("guard: an advance sourced to an ungrouped PAID row stays spendable", async () => {
    const w = await checkGroup("nogroup");
    await prisma.invoicePayment.updateMany({
      where: { id: { in: [w.row1, w.row2] } },
      data: { paymentGroupId: null },
    });
    await bounce(w.row2); // no longer in row 1's group, so it says nothing about row 1's excess
    expect(await readers(w)).toEqual(spendable(w.advanceId));
  });

  it("guard: a bounced row in ANOTHER tenant with the same group id never touches this tenant's credit", async () => {
    const w = await checkGroup("mine");
    const other = await checkGroup("other", "PAID", w.groupId);
    await bounce(other.row2);
    expect(await readers(w)).toEqual(spendable(w.advanceId));
  });
});
