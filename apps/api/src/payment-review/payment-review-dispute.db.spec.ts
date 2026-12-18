/**
 * W-1491 P2 (T12): a flagged payment still counts everywhere and the buyer never sees the flag. Collected only by
 * `jest.db.config.js`. SAFETY: one throwaway `qa-w1491-*` tenant approved by `assertTestTenant`, removed in `afterAll`.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { invoiceDetailFor } from "../common/staff-only-fields";
import { PrismaService } from "../prisma/prisma.service";
import { readReceivables } from "../receivables/receivables-reader";
import { TenantContextService } from "../tenant/tenant-context.service";
import { clearPaymentFlag, flagPayment } from "./payment-review-writer";

const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs"); // eslint-disable-line @typescript-eslint/no-var-requires

const RUN = randomUUID().slice(0, 8);
const NOW = new Date("2026-12-18T15:00:00.000Z");

describeDb("payment flag (W-1491 P2), real Postgres", () => {
  let prisma: PrismaService;
  let tenantId = "";

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(new TenantContextService());
    await prisma.$connect();
  });

  afterAll(async () => {
    if (tenantId) {
      await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.invoicePayment
        .deleteMany({ where: { invoice: { tenantId } } })
        .catch(() => undefined);
      await prisma.invoice.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.customer.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.user.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await prisma?.$disconnect();
  });

  it("T12: a flagged payment still counts and the buyer never sees the flag", async () => {
    const slug = assertTestTenant(`qa-w1491-${RUN}-flag`, "payment-review-dispute.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `W1491 ${slug}` } });
    tenantId = tenant.id;
    const mkUser = (role: "CUSTOMER" | "OPERATOR", n: string) =>
      prisma.user.create({
        data: { email: `${n}-${slug}@example.invalid`, username: `${n}-${slug}`, role, tenantId },
      });
    const buyer = await mkUser("CUSTOMER", "buyer");
    const staff = await mkUser("OPERATOR", "staff");
    const customer = await prisma.customer.create({
      data: { userId: buyer.id, businessName: "Acme flag", contactName: "flag", tenantId },
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        invoiceNumber: `INV-W1491-${RUN}-F`,
        status: "SENT",
        subtotal: 300,
        total: 300,
        dueDate: new Date("2026-12-01T00:00:00Z"),
      },
    });
    const pay = await prisma.invoicePayment.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        amount: 100,
        method: "CASH",
        status: "PAID",
      } as never,
    });
    const balances = async () =>
      (
        await readReceivables(prisma as never, {
          tenantId,
          now: NOW,
          zone: null,
          tenantContext: null,
        })
      ).rows.map((r) => [r.invoiceId, r.balance, r.bucket ?? null]);
    const before = await balances();
    expect(before[0][1]).toBe(200);

    const ctx = {
      tenantId,
      userId: staff.id,
      actor: { userId: staff.id, impersonatedBy: null, via: "STAFF" as const },
    };
    await flagPayment({ db: prisma }, ctx, {
      paymentId: pay.id,
      reason: "customer disputes the amount",
    });
    expect(await balances()).toEqual(before); // balance and aging unchanged

    const flagged = await prisma.invoicePayment.findUniqueOrThrow({ where: { id: pay.id } });
    expect(flagged).toMatchObject({
      disputedById: staff.id,
      disputeReason: "customer disputes the amount",
    });
    const buyerView = invoiceDetailFor(
      { role: "CUSTOMER" },
      { id: invoice.id, payments: [flagged] },
    );
    expect(JSON.stringify(buyerView)).not.toMatch(/dispute/i);

    const rows = await prisma.auditLog.findMany({ where: { tenantId, action: "payment.flagged" } });
    expect(rows).toHaveLength(1);
    await clearPaymentFlag({ db: prisma }, ctx, { paymentId: pay.id });
    expect(await balances()).toEqual(before);
  });

  it("T12 census: disputedAt is read only by the reader and written only by the writer", () => {
    const root = path.join(__dirname, "..");
    const readers: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (
          /\.ts$/.test(e.name) &&
          !/\.spec\.ts$/.test(e.name) &&
          /disputedAt/.test(fs.readFileSync(p, "utf8"))
        )
          readers.push(path.relative(root, p).replace(/\\/g, "/"));
      }
    };
    walk(root);
    expect(readers.sort()).toEqual([
      "payment-review/payment-review-reader.ts",
      "payment-review/payment-review-writer.ts",
    ]);
  });
});
