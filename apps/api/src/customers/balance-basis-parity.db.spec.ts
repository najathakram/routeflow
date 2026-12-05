/**
 * IF-5a (invoice-first decision, section 4 attack 3): ONE balance basis, pinned in one file. One customer, one instant:
 * the invoice block's open balance = the account statement's `openBalance` = the customers list's `openBalance` = the
 * customers CSV cell, to the cent. Every later PR that adds a balance surface adds its case HERE as a merge condition
 * (W-1475's statement ledger closing, IF-4b account rows, IF-3c opening invoices, IF-2c corrected and voided invoices),
 * and `balance-readers.census.spec.ts` fails when a new reader of the basis is not listed.
 *
 * Collected only by `jest.db.config.js`, run via `npm run local:test:db`; `requireLocalDatabaseUrl()` refuses any
 * non-local host. SAFETY: every tenant is a throwaway `qa-if5a-<run>-<n>-<label>` slug approved by `assertTestTenant`;
 * `afterAll` deletes exactly the rows THIS run created, in FK order. Dummy data only.
 */
import { randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { SEND_SNAPSHOT_INCLUDE } from "../invoices/invoice-send-snapshot";
import { readInvoiceAccountBalance } from "./invoice-account-balance";
import { buildAccountStatement } from "./account-statement";
import { CustomersService } from "./customers.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("one balance basis (IF-5a parity pin), real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
  });

  afterAll(async () => {
    for (const tenantId of [...tenantIds].reverse()) {
      // eslint-disable-next-line no-await-in-loop
      await cleanup(tenantId).catch((e) => {
        console.warn(`balance-basis-parity.db.spec: cleanup of tenant ${tenantId} failed: ${e}`);
      });
    }
    await prisma?.$disconnect();
  });

  async function cleanup(tenantId: string): Promise<void> {
    await prisma.invoicePayment.deleteMany({ where: { tenantId } });
    await prisma.creditNote.deleteMany({ where: { tenantId } });
    await prisma.invoice.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  async function seedInvoice(
    tenantId: string,
    customerId: string,
    label: string,
    total: number,
    status: "SENT" | "PARTIAL" | "PAID" | "VOID",
    paid = 0,
  ) {
    const inv = await prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        invoiceNumber: `INV-IF5A-${RUN}-${label}`,
        status,
        subtotal: total,
        total,
        issueDate: new Date("2026-11-01T00:00:00.000Z"),
        dueDate: new Date("2099-01-01T00:00:00.000Z"),
      },
    });
    if (paid)
      await prisma.invoicePayment.create({
        data: { tenantId, invoiceId: inv.id, amount: paid, method: "CASH", status: "PAID" },
      });
    return inv.id;
  }

  it("one customer, one instant", async () => {
    seq += 1;
    const slug = assertTestTenant(
      `qa-if5a-${RUN}-${seq}-parity`,
      "balance-basis-parity.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `IF5A ${slug}` } });
    tenantIds.push(tenant.id);
    const t = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId: t },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: "Acme Parity",
        contactName: "Acme Parity",
        tenantId: t,
      },
    });

    const sentId = await seedInvoice(t, customer.id, "sent", 100, "SENT");
    await seedInvoice(t, customer.id, "partial", 60, "PARTIAL", 25);
    await seedInvoice(t, customer.id, "void", 40, "VOID");
    await seedInvoice(t, customer.id, "paid", 30, "PAID", 30);
    await prisma.creditNote.create({
      data: {
        tenantId: t,
        customerId: customer.id,
        creditNoteNumber: `CN-IF5A-${RUN}`,
        amount: 20,
        amountUsed: 0,
      },
    });

    const service = new CustomersService(
      prisma,
      { get: () => null } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const admin = { sub: "admin-if5a", tenantId: t, role: "TENANT_ADMIN" as const };
    const now = new Date();

    await tenantCtx.run(t, async () => {
      const model = await prisma.forTenant().invoice.findUnique({
        where: { id: sentId },
        include: SEND_SNAPSHOT_INCLUDE,
      });
      const block = await readInvoiceAccountBalance(
        prisma,
        model as never,
        { showAccountBalance: true },
        now,
      );
      const statement = await buildAccountStatement(prisma, customer, { staff: true, now });
      const listed = (await service.findAll({ page: 1, limit: 20 }, admin)).data.find(
        (c) => c.id === customer.id,
      ) as { openBalance?: number } | undefined;
      const csv = (await service.exportCustomers({}, admin)).split("\n");
      const csvCell = csv[1].split(",").slice(-2)[0];

      if (!block.show) throw new Error("expected the invoice account block");
      // SENT 100 + PARTIAL 60 less 25 paid; VOID and PAID owe nothing; the credit note is not netted here.
      expect(block.openBalance).toBe(135);
      expect(statement.openBalance).toBe(135);
      expect(listed?.openBalance).toBe(135);
      expect(csv).toHaveLength(2);
      expect(csvCell).toBe("135.00");
      expect(statement.creditAvailable).toBe(20);
      expect(statement.afterCredit).toBe(115);

      // IF-4b: the `account` mode rows equal the statement's own openBalance, creditAvailable and afterCredit.
      const accountBlock = await readInvoiceAccountBalance(
        prisma,
        model as never,
        { showAccountBalance: true, accountBalanceMode: "account" },
        now,
      );
      if (!accountBlock.show || !accountBlock.credit) throw new Error("expected the account rows");
      expect(accountBlock.openBalance).toBe(statement.openBalance);
      expect(accountBlock.credit.available).toBe(statement.creditAvailable);
      expect(accountBlock.credit.afterCredit).toBe(statement.afterCredit);
    });
  });
});
