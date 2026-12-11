/**
 * B1602: the ledger payment (`BookkeepingService.recordPayment`, POST /bookkeeping/transactions/:id/payments) refuses
 * CREDIT_NOTE and ADVANCE the way the invoice record does (`InvoicesService.recordPayment`): those methods are written
 * only by the dedicated apply actions, which debit the source balance. Same 400, same message, and nothing is written.
 *
 * The route's body is `RecordPaymentDto` (`@IsEnum(PaymentMethod)`), so both methods pass validation and reach the
 * service; the refusal has to live in the writer.
 *
 * Runs only in the DB lane (RUN_DB_SPECS and a local DATABASE_URL; `requireLocalDatabaseUrl()` refuses anything else).
 * Every tenant is a throwaway `qa-b1602-*` slug approved by `assertTestTenant`, deleted in `afterAll`. Dummy data only.
 */

jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { BadRequestException } from "@nestjs/common";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import {
  buildDbPaymentServices,
  createPaymentSeeder,
  invoiceMoney,
} from "../common/testing/payment-db-harness";
import { RecordPaymentDto } from "./dto/record-payment.dto";

/** The invoice record's message (invoices.service.ts `recordPayment`), the one every staff writer gives. */
const RECORD_REFUSAL =
  "Use the dedicated 'Apply Credit Note' or 'Apply Advance Payment' actions for these methods so the source balance is properly debited.";

const SOURCE_METHODS = ["CREDIT_NOTE", "ADVANCE"] as const;

describeDb("B1602 ledger payment refuses the source-balance methods on a real database", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let seed: ReturnType<typeof createPaymentSeeder>;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "b1602", "ledger-payment-method.db.spec.ts");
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
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenantConfig.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  it.each(SOURCE_METHODS)(
    "the route's DTO accepts %s, so the writer is the only gate",
    async (method) => {
      const dto = plainToInstance(RecordPaymentDto, { amount: 40, method });
      expect(await validate(dto)).toEqual([]);
    },
  );

  it.each(SOURCE_METHODS)(
    "%s on a $100 SENT invoice is a 400 with the invoice record's message, and nothing is written",
    async (method) => {
      const tenantId = await seed.tenant(`m-${method.toLowerCase()}`);
      const customerId = await seed.customer(tenantId);
      const invoiceId = await seed.invoice(tenantId, customerId, 100, { status: "SENT" });
      const { bookkeeping } = buildDbPaymentServices(prisma);

      const outcome: any = await tenantCtx
        .run(tenantId, () =>
          bookkeeping.recordPayment(invoiceId, { amount: 40, method } as any, TEST_RECORDER),
        )
        .then(
          (value: any) => ({ accepted: value?.status ?? "ok" }),
          (e: unknown) => e,
        );

      // The stored rows first, so a red run names exactly what was written.
      const rows = await prisma.invoicePayment.findMany({
        where: { invoiceId },
        select: { method: true, amount: true, status: true, checkStatus: true },
      });
      expect({ outcome: outcome?.accepted ?? "refused", rows }).toEqual({
        outcome: "refused",
        rows: [],
      });
      expect(outcome).toBeInstanceOf(BadRequestException);
      expect(outcome.message).toBe(RECORD_REFUSAL);
      expect(await invoiceMoney(prisma, invoiceId)).toEqual({
        status: "SENT",
        paid: 0,
        rows: 0,
        amounts: [],
      });
    },
  );

  it("control: CASH on the same shape still records (the refusal names only the two source methods)", async () => {
    const tenantId = await seed.tenant("m-cash");
    const customerId = await seed.customer(tenantId);
    const invoiceId = await seed.invoice(tenantId, customerId, 100, { status: "SENT" });
    const { bookkeeping } = buildDbPaymentServices(prisma);

    const res: any = await tenantCtx.run(tenantId, () =>
      bookkeeping.recordPayment(invoiceId, { amount: 40, method: "CASH" } as any, TEST_RECORDER),
    );
    expect(res.status).toBe("PARTIAL");
    expect(await invoiceMoney(prisma, invoiceId)).toEqual({
      status: "PARTIAL",
      paid: 40,
      rows: 1,
      amounts: [40],
    });
  });
});
