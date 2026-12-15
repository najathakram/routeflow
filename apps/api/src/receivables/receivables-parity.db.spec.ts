/**
 * SA-1551 (row 38) R1, section 4: the reader's OWED + DELIVERED_NOT_INVOICED rows are EXACTLY the statement basis
 * (`OPEN_BALANCE_INVOICE_WHERE`, SA-1164) that still owes, row for row and cent for cent, on a real Postgres. Every
 * invoice status, every order status a DRAFT can sit on, no order, and confirmed / pending / draft / void payments.
 * When this holds, switching a statement reader to `readReceivables` (R3) cannot move a cent.
 *
 * Every tenant is a throwaway `qa-sa1551p-*` slug approved by `assertTestTenant`, deleted in `afterAll`. Dummy data.
 */
import { randomUUID } from "crypto";
import { InvoiceStatus, OrderStatus, type PaymentStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { confirmedBalance } from "../invoices/invoice-balance-classify";
import {
  OPEN_BALANCE_INVOICE_SELECT,
  OPEN_BALANCE_INVOICE_WHERE,
} from "../customers/open-balance-basis";
import { readReceivables } from "./receivables-reader";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const FILE = "receivables-parity.db.spec.ts";
const RUN = randomUUID().slice(0, 8);

const PAYMENT_SETS: Array<Array<[number, PaymentStatus]>> = [
  [],
  [[40, "PAID"]],
  [[100, "PAID"]],
  [[110, "PAID"]],
  [[60, "PENDING"]],
  [
    [33.33, "PAID"],
    [50, "DRAFT"],
    [10, "VOID"],
  ],
];

describeDb(
  "readReceivables <-> OPEN_BALANCE_INVOICE_WHERE parity (SA-1551 section 4), real Postgres",
  () => {
    let prisma: PrismaService;
    let tenantId = "";

    beforeAll(async () => {
      requireLocalDatabaseUrl();
      prisma = new PrismaService(new TenantContextService());
      await prisma.$connect();
    });

    afterAll(async () => {
      const swallow = () => undefined;
      if (tenantId) {
        const where = { where: { tenantId } };
        await prisma.invoicePayment.deleteMany(where).catch(swallow);
        await prisma.invoice.deleteMany(where).catch(swallow);
        await prisma.order.deleteMany(where).catch(swallow);
        await prisma.customer.deleteMany(where).catch(swallow);
        await prisma.user.deleteMany(where).catch(swallow);
        await prisma.tenantConfig.deleteMany(where).catch(swallow);
        await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
      }
      await prisma?.$disconnect();
    });

    it("returns the statement basis's owing invoices, row for row, with the same balance", async () => {
      const slug = assertTestTenant(`qa-sa1551p-${RUN}`, FILE) as string;
      tenantId = (await prisma.tenant.create({ data: { slug, name: `SA1551 ${slug}` } })).id;
      const user = await prisma.user.create({
        data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
      });
      const customerId = (
        await prisma.customer.create({
          data: { userId: user.id, businessName: "acme parity", contactName: "acme", tenantId },
        })
      ).id;

      let n = 0;
      const orderStatuses: Array<OrderStatus | null> = [null, ...Object.values(OrderStatus)];
      for (const status of Object.values(InvoiceStatus))
        for (const orderStatus of status === InvoiceStatus.DRAFT ? orderStatuses : [null])
          for (const payments of PAYMENT_SETS) {
            n += 1;
            const orderId = orderStatus
              ? (
                  await prisma.order.create({
                    data: {
                      tenantId,
                      customerId,
                      status: orderStatus,
                      total: 0,
                      orderNumber: `ORD-SA1551P-${RUN}-${n}`,
                    },
                  })
                ).id
              : undefined;
            const inv = await prisma.invoice.create({
              data: {
                tenantId,
                customerId,
                orderId,
                invoiceNumber: `INV-SA1551P-${RUN}-${n}`,
                status,
                subtotal: 100,
                total: 100,
                dueDate: new Date("2026-10-15T00:00:00.000Z"),
              },
            });
            for (const [amount, ps] of payments)
              await prisma.invoicePayment.create({
                data: { tenantId, invoiceId: inv.id, amount, method: "CASH", status: ps },
              });
          }

      // W-1552: a no-order invoice issued, paid 100, reopened and raised to 120 (sentAt kept): 20.00 in both copies
      const reopened = await prisma.invoice.create({
        data: {
          tenantId,
          customerId,
          invoiceNumber: `INV-SA1551P-${RUN}-reopened`,
          status: InvoiceStatus.DRAFT,
          subtotal: 120,
          total: 120,
          dueDate: new Date("2026-10-15T00:00:00.000Z"),
          sentAt: new Date("2026-10-01T15:00:00.000Z"),
        },
      });
      await prisma.invoicePayment.create({
        data: { tenantId, invoiceId: reopened.id, amount: 100, method: "CASH", status: "PAID" },
      });

      const basis = await prisma.invoice.findMany({
        where: { tenantId, ...OPEN_BALANCE_INVOICE_WHERE },
        select: { id: true, ...OPEN_BALANCE_INVOICE_SELECT },
      });
      const expected = basis
        .map((i) => ({ id: i.id, balance: confirmedBalance(i.total, i.payments) }))
        .filter((r) => r.balance > 0)
        .sort((a, b) => a.id.localeCompare(b.id));

      const { rows, summary } = await readReceivables(prisma, {
        tenantId,
        now: new Date("2026-12-01T05:30:00.000Z"),
        zone: "America/Chicago",
        tenantContext: null,
      });
      const actual = rows
        .filter((r) => r.kind !== "OTHER_DRAFT")
        .map((r) => ({ id: r.invoiceId, balance: r.balance }))
        .sort((a, b) => a.id.localeCompare(b.id));

      expect(expected.length).toBeGreaterThan(10); // the matrix is not vacuous
      expect(actual).toEqual(expected);
      expect(actual).toContainEqual({ id: reopened.id, balance: 20 });
      const cents = expected.reduce((s, r) => s + Math.round(r.balance * 100), 0);
      expect(Math.round(summary.openBalance * 100)).toBe(cents);
    }, 120_000);
  },
);
