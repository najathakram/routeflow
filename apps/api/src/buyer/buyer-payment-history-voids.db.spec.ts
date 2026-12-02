/**
 * W-1469 H-3p (owner, Q4b: "Hide voids from customers"): the buyer portal's payment history
 * (`GET /buyer/payments`, `BuyerController.getPayments`) shows received payments and bounced checks only. A staff void,
 * an unconfirmed (DRAFT) and a pending (PENDING) row are staff-only: not in the page and not in the count. A bounced
 * check (stored VOID with checkStatus BOUNCED) stays, since the buyer owes that money again.
 *
 * Runs only in the DB lane (RUN_DB_SPECS and a local DATABASE_URL; `requireLocalDatabaseUrl()` refuses anything else).
 * Every tenant is a throwaway `qa-h3p-*` slug approved by `assertTestTenant`, deleted in `afterAll`. Dummy data only.
 */

jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { createPaymentSeeder } from "../common/testing/payment-db-harness";
import { BuyerController } from "./buyer.controller";

describeDb("H-3p buyer payment history hides staff-voided rows on a real database", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let seed: ReturnType<typeof createPaymentSeeder>;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "h3p", "buyer-payment-history-voids.db.spec.ts");
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of seed?.tenantIds ?? []) {
      const where = { where: { tenantId } };
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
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

  /** getPayments reads only `prisma`; every other collaborator is unused here. */
  function controller(): BuyerController {
    const deps: unknown[] = Array(19).fill(undefined);
    deps[16] = prisma;
    return new (BuyerController as any)(...deps);
  }

  it("the page and the count hold the received rows and the bounced check only", async () => {
    const tenantId = await seed.tenant("hist");
    const customerId = await seed.customer(tenantId);
    const invoiceId = await seed.invoice(tenantId, customerId, 500, { status: "PARTIAL" });
    const row = (label: string, data: Record<string, unknown>, day: number) =>
      prisma.invoicePayment.create({
        data: {
          invoiceId,
          tenantId,
          amount: 10 * day,
          method: "CASH",
          status: "PAID",
          reference: label,
          paidAt: new Date(`2026-10-${String(day).padStart(2, "0")}T12:00:00Z`),
          ...data,
        } as any,
      });
    await row("received-cash", {}, 1);
    await row("staff-void-cash", { status: "VOID" }, 2);
    await row("bounced-check", { method: "CHECK", status: "VOID", checkStatus: "BOUNCED" }, 3);
    await row("voided-check", { method: "CHECK", status: "VOID", checkStatus: "RECORDED" }, 4);
    await row("cleared-check", { method: "CHECK", checkStatus: "CLEARED" }, 5);
    await row("unconfirmed-cash", { status: "DRAFT" }, 6);
    await row("pending-check", { method: "CHECK", status: "PENDING", checkStatus: "RECORDED" }, 7);

    const res: any = await tenantCtx.run(tenantId, () =>
      controller().getPayments({ customerId } as any),
    );

    const shown = res.data.map(
      (p: any) => `${p.method} ${p.status} ${p.checkStatus ?? "-"} ${p.amount}`,
    );
    expect({ shown, total: res.meta.total }).toEqual({
      shown: ["CHECK PAID CLEARED 50", "CHECK VOID BOUNCED 30", "CASH PAID - 10"],
      total: 3,
    });
  });
});
