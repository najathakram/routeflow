/**
 * P5 (AUDIT-7 F4): the open-balance basis (`open-balance-basis.ts`) on a REAL Postgres. Before this file it had one mock
 * spec, so nothing ran its Prisma where (a top-level `OR` with a relation filter on the order) as SQL.
 *
 * One customer gets one invoice of each kind, each with a power-of-two total, so the open balance that
 * `openBalancesByCustomer` (the customers list's reader) prints names exactly which invoices the basis let in:
 *  - in:  SENT $1, PARTIAL $2 with $0.50 PAID (and a $0.25 VOID payment that must not count), OVERDUE $4,
 *         DRAFT on a DELIVERED order $256, DRAFT on a REFUSED order $512;
 *  - out: PAID $8, VOID $16, WRITTEN_OFF $32, DRAFT with no order $64, DRAFT on a CONFIRMED order $128.
 * The open balance must be $1 + $1.50 + $4 + $256 + $512 = $774.50. Any invoice wrongly let in or kept out changes it
 * by a distinct power of two, and a VOID payment wrongly counted makes it $774.25. A second customer in another tenant
 * must not move it.
 *
 * Runs only in the DB lane (RUN_DB_SPECS and a local DATABASE_URL; `requireLocalDatabaseUrl()` refuses anything else).
 * Every tenant is a throwaway `qa-p5obb-*` slug approved by `assertTestTenant`, deleted in `afterAll`. Dummy data only.
 */

jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import type { PaymentStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { createPaymentSeeder } from "../common/testing/payment-db-harness";
import { OPEN_BALANCE_INVOICE_SELECT, OPEN_BALANCE_INVOICE_WHERE } from "./open-balance-basis";
import { openBalancesByCustomer } from "./open-balances";

describeDb("P5 open-balance basis on a real database", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let seed: ReturnType<typeof createPaymentSeeder>;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    seed = createPaymentSeeder(prisma, "p5obb", "open-balance-basis.db.spec.ts");
  });

  afterAll(async () => {
    await dropSeededTenants();
    await prisma?.$disconnect();
  });

  /** Deletes exactly the tenants this file seeded, in FK order. A failed cleanup never masks a test's result. */
  async function dropSeededTenants() {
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
  }

  async function seedPayment(
    tenantId: string,
    invoiceId: string,
    amount: number,
    status: PaymentStatus = "PAID",
  ) {
    const p = await prisma.invoicePayment.create({
      data: { tenantId, invoiceId, amount, method: "CASH", status },
    });
    return p.id as string;
  }

  it("selects exactly the receivable invoices and sums them to $774.50", async () => {
    const tenantId = await seed.tenant("basis");
    const customerId = await seed.customer(tenantId);
    const far = new Date(Date.now() + 30 * 86_400_000); // due later: only the OVERDUE row is past due
    const past = new Date(Date.now() - 30 * 86_400_000);
    const inv = (total: number, status: string, orderStatus?: string) =>
      (async () =>
        seed.invoice(tenantId, customerId, total, {
          status,
          dueDate: status === "OVERDUE" ? past : far,
          orderId: orderStatus
            ? await seed.order(tenantId, customerId, orderStatus, total)
            : undefined,
        }))();

    const ids = {
      sent: await inv(1, "SENT"),
      partial: await inv(2, "PARTIAL"),
      overdue: await inv(4, "OVERDUE"),
      paid: await inv(8, "PAID"),
      void: await inv(16, "VOID"),
      writtenOff: await inv(32, "WRITTEN_OFF"),
      draftNoOrder: await inv(64, "DRAFT"),
      draftOpenOrder: await inv(128, "DRAFT", "CONFIRMED"),
      draftDelivered: await inv(256, "DRAFT", "DELIVERED"),
      draftRefused: await inv(512, "DRAFT", "REFUSED"),
    };
    await seedPayment(tenantId, ids.partial, 0.5, "PAID");
    await seedPayment(tenantId, ids.partial, 0.25, "VOID");
    await seedPayment(tenantId, ids.paid, 8, "PAID");

    // A customer in another tenant with an open invoice: never part of this customer's figure.
    const otherTenant = await seed.tenant("other");
    const otherCustomer = await seed.customer(otherTenant);
    await seed.invoice(otherTenant, otherCustomer, 1024, { status: "SENT", dueDate: far });

    const selected = await tenantCtx.run(tenantId, () =>
      prisma.forTenant().invoice.findMany({
        where: { customerId, ...OPEN_BALANCE_INVOICE_WHERE },
        select: { id: true, ...OPEN_BALANCE_INVOICE_SELECT },
      }),
    );
    expect(selected.map((r) => r.id).sort()).toEqual(
      [ids.sent, ids.partial, ids.overdue, ids.draftDelivered, ids.draftRefused].sort(),
    );

    const balances = await tenantCtx.run(tenantId, () =>
      openBalancesByCustomer(prisma, [customerId, otherCustomer], new Date()),
    );
    expect(balances.get(customerId)).toBe(774.5);
    expect(balances.has(otherCustomer)).toBe(false);
  });

  it("selects a no-order DRAFT with sentAt (reopened) and sums it; one never sent stays out (W-1552)", async () => {
    const tenantId = await seed.tenant("reopened");
    const customerId = await seed.customer(tenantId);
    const far = new Date(Date.now() + 30 * 86_400_000);
    const sent = await seed.invoice(tenantId, customerId, 1, { status: "SENT", dueDate: far });
    const reopened = await seed.invoice(tenantId, customerId, 120, {
      status: "DRAFT",
      dueDate: far,
    });
    await prisma.invoice.update({ where: { id: reopened }, data: { sentAt: new Date() } });
    await seedPayment(tenantId, reopened, 100, "PAID");
    await seed.invoice(tenantId, customerId, 64, { status: "DRAFT", dueDate: far }); // never sent: out

    const selected = await tenantCtx.run(tenantId, () =>
      prisma.forTenant().invoice.findMany({
        where: { customerId, ...OPEN_BALANCE_INVOICE_WHERE },
        select: { id: true },
      }),
    );
    expect(selected.map((r) => r.id).sort()).toEqual([sent, reopened].sort());
    const balances = await tenantCtx.run(tenantId, () =>
      openBalancesByCustomer(prisma, [customerId], new Date()),
    );
    expect(balances.get(customerId)).toBe(21); // 1 + (120 - 100)
  });
});
