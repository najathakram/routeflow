/**
 * W-1491 P3 (D10, D11; T14, T15, T16, T21): the guard of `CustomersService.applyAdvancePaymentToInvoice` on a REAL
 * Postgres. A replay carrying the seen balance is refused under the lock; the bulk guard `{ exact, refuseDisputed }`
 * refuses a row that would apply short, an advance that moved, and an invoice that gained a dispute. Every refusal
 * writes nothing. Throwaway `qa-p3g-*` tenants (assertTestTenant), dummy data, deleted in afterAll.
 */

jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { TEST_RECORDER } from "../common/testing/test-recorder";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import {
  buildDbPaymentServices,
  createPaymentSeeder,
  invoiceMoney,
} from "../common/testing/payment-db-harness";

describeDb("W-1491 P3 advance apply guard on a real database", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let seed: ReturnType<typeof createPaymentSeeder>;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "p3g", "advance-guard.db.spec.ts");
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of seed?.tenantIds ?? []) {
      const where = { where: { tenantId } };
      await prisma.invoiceFollowUpState.deleteMany(where).catch(swallow);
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

  async function world(label: string, invoiceTotal: number, advance: number) {
    const tenantId = await seed.tenant(label);
    const customerId = await seed.customer(tenantId);
    const invoiceId = await seed.invoice(tenantId, customerId, invoiceTotal);
    const ap = await prisma.advancePayment.create({
      data: { tenantId, customerId, amount: advance, balance: advance, method: "CASH" },
    });
    return { tenantId, customerId, invoiceId, apId: ap.id as string };
  }
  const balanceOf = async (id: string) =>
    Number((await prisma.advancePayment.findUniqueOrThrow({ where: { id } })).balance);

  // The 5th argument (the guard) is a P3 addition: cast so this file compiles against the P1a door too.
  type Door = (
    ap: string,
    dto: { invoiceId: string; amount?: number },
    customerId: string,
    by: typeof TEST_RECORDER,
    guard?: { seenBalance?: number; exact?: boolean; refuseDisputed?: boolean },
  ) => Promise<any>;
  const door = (customers: unknown): Door =>
    (customers as { applyAdvancePaymentToInvoice: Door }).applyAdvancePaymentToInvoice.bind(
      customers,
    );
  const codeOf = (e: any) => e?.getResponse?.()?.code ?? e?.message ?? "none";

  it("T14: a replayed apply carrying the same seenBalance is refused under the lock [two ADVANCE rows, advance 40, invoice paid 60]", async () => {
    const w = await world("replay", 60, 100);
    const { customers } = buildDbPaymentServices(prisma);
    const apply = door(customers);
    const run = () =>
      tenantCtx.run(w.tenantId, () =>
        apply(w.apId, { invoiceId: w.invoiceId, amount: 30 }, w.customerId, TEST_RECORDER, {
          seenBalance: 60,
        }),
      );
    await run();
    const second = await run().catch((e: unknown) => e);

    expect(codeOf(second)).toBe("ALLOCATION_BALANCE_CHANGED");
    expect(await invoiceMoney(prisma, w.invoiceId)).toMatchObject({ paid: 30, rows: 1 });
    expect(await balanceOf(w.apId)).toBe(70);
  });

  it("T15: a DRAFT recorded after the preview: exact apply is refused ADVANCE_APPLY_SHORT, nothing written [applied 40 ok]", async () => {
    const w = await world("draft", 100, 100);
    await prisma.invoicePayment.create({
      data: {
        tenantId: w.tenantId,
        invoiceId: w.invoiceId,
        amount: 60,
        method: "CASH",
        status: "DRAFT",
      },
    });
    const { customers } = buildDbPaymentServices(prisma);

    const err = await tenantCtx
      .run(w.tenantId, () =>
        door(customers)(
          w.apId,
          { invoiceId: w.invoiceId, amount: 100 },
          w.customerId,
          TEST_RECORDER,
          { seenBalance: 100, exact: true, refuseDisputed: true },
        ),
      )
      .catch((e: unknown) => e);

    expect(codeOf(err)).toBe("ADVANCE_APPLY_SHORT");
    expect(await balanceOf(w.apId)).toBe(100);
    expect(await prisma.invoicePayment.count({ where: { invoiceId: w.invoiceId } })).toBe(1);
  });

  it("T16: an advance drawn elsewhere after the preview: exact apply is refused ADVANCE_BALANCE_CHANGED [applied the remainder]", async () => {
    const w = await world("drawn", 100, 100);
    await prisma.advancePayment.update({ where: { id: w.apId }, data: { balance: 70 } });
    const { customers } = buildDbPaymentServices(prisma);

    const err = await tenantCtx
      .run(w.tenantId, () =>
        door(customers)(
          w.apId,
          { invoiceId: w.invoiceId, amount: 100 },
          w.customerId,
          TEST_RECORDER,
          { seenBalance: 100, exact: true, refuseDisputed: true },
        ),
      )
      .catch((e: unknown) => e);

    expect(codeOf(err)).toBe("ADVANCE_BALANCE_CHANGED");
    expect(err?.getResponse?.()?.balance).toBe(70);
    expect(await balanceOf(w.apId)).toBe(70);
    expect(await prisma.invoicePayment.count({ where: { invoiceId: w.invoiceId } })).toBe(0);
  });

  it("T21: an invoice that gained a dispute after the preview is refused MATCH_INVOICE_DISPUTED, advance unchanged [applied]", async () => {
    const w = await world("disputed", 100, 100);
    await prisma.invoiceFollowUpState.create({
      data: {
        tenantId: w.tenantId,
        invoiceId: w.invoiceId,
        disputeOpenedAt: new Date(),
        disputeReason: "wrong price",
      },
    });
    const { customers } = buildDbPaymentServices(prisma);

    const err = await tenantCtx
      .run(w.tenantId, () =>
        door(customers)(
          w.apId,
          { invoiceId: w.invoiceId, amount: 100 },
          w.customerId,
          TEST_RECORDER,
          { seenBalance: 100, exact: true, refuseDisputed: true },
        ),
      )
      .catch((e: unknown) => e);

    expect(codeOf(err)).toBe("MATCH_INVOICE_DISPUTED");
    expect(await balanceOf(w.apId)).toBe(100);
    expect(await prisma.invoicePayment.count({ where: { invoiceId: w.invoiceId } })).toBe(0);
  });
});
