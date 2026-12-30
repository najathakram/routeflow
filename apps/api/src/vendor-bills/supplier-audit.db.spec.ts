/**
 * W-1504 PR-4 (R8; T17, T18), real Postgres: every supplier-bill money write leaves one v1 audit row in its own
 * transaction. Void always (not only when it degraded), revert, payment, supplier payment, supplier-credit draw and
 * hand-back, delete and bulk delete (one row per bill), and the payment-to-credit row gains the envelope.
 *
 * Master before this PR: void wrote a row only on a receipt shortfall; the rest wrote none. Collected only by
 * `jest.db.config.js`. Throwaway `qa-w1504-*` tenants; harness mirrors vendor-bills.move-to-credit.db.spec.ts.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InventoryService } from "../inventory/inventory.service";
import { VendorBillsService } from "./vendor-bills.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { StorageService } from "../storage/storage.service";
import { ProductAliasService } from "../import/product-alias.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("Supplier-bill audit rows (W-1504 PR-4) — real Postgres", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let bills: VendorBillsService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VendorBillsService,
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
        {
          provide: PlatformConfigService,
          useValue: {
            prepareAiCall: jest.fn(),
            requireAiTenant: jest.fn(),
            recordAiUsage: jest.fn(),
          },
        },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: DuplicateMatchService,
          useValue: {
            normalizeNumber: (raw: string) => (raw ?? "").toUpperCase().replace(/\s+/g, ""),
            findVendorBillDuplicate: jest.fn().mockResolvedValue(null),
            findScanDuplicate: jest.fn().mockResolvedValue(null),
          },
        },
        { provide: StorageService, useValue: { upload: jest.fn(), presignedUrl: jest.fn() } },
        {
          provide: ProductAliasService,
          useValue: { resolveMany: jest.fn(), learn: jest.fn(), unlearn: jest.fn() },
        },
      ],
    }).compile();
    bills = module.get(VendorBillsService);
  });

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await (async () => {
        const ids = (
          await prisma.vendorBill.findMany({ where: { tenantId }, select: { id: true } })
        ).map((b) => b.id);
        await prisma.billPayment.deleteMany({ where: { vendorBillId: { in: ids } } });
        await prisma.vendorBillItem.deleteMany({ where: { vendorBillId: { in: ids } } });
        await prisma.vendorBill.deleteMany({ where: { tenantId } });
        await prisma.stockMovement.deleteMany({ where: { tenantId } });
        await prisma.stockLot.deleteMany({ where: { tenantId } });
        await prisma.supplierCredit.deleteMany({ where: { tenantId } });
        await prisma.auditLog.deleteMany({ where: { tenantId } });
        await prisma.product.deleteMany({ where: { tenantId } });
        await prisma.supplier.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.tenant.delete({ where: { id: tenantId } });
      })().catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.error(`supplier-audit cleanup failed for tenant ${tenantId}:`, e);
      });
    }
    await prisma?.$disconnect();
  });

  async function world(label: string) {
    seq += 1;
    const slug = assertTestTenant(`qa-w1504-${RUN}-${seq}-${label}`, "supplier-audit.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `Audit ${slug}` } });
    tenantIds.push(tenant.id);
    const user = await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "OPERATOR",
        tenantId: tenant.id,
      },
    });
    const supplier = await prisma.supplier.create({
      data: { name: `Supplier ${slug}`, tenantId: tenant.id },
    });
    const bill = (n: string, data: { status: string; totalOwed: number; received?: boolean }) =>
      prisma.vendorBill.create({
        data: {
          billNumber: `B-${seq}-${n}`,
          supplierId: supplier.id,
          status: data.status as never,
          totalOwed: data.totalOwed,
          totalPaid: 0,
          billDate: new Date("2026-08-01T00:00:00.000Z"),
          receivedDate: data.received ? new Date("2026-08-02T00:00:00.000Z") : null,
          tenantId: tenant.id,
        },
      });
    const run = <T>(fn: () => Promise<T>) => ctx.run(tenant.id, fn);
    const rows = (action?: string) =>
      prisma.auditLog.findMany({
        where: { tenantId: tenant.id, ...(action ? { action } : {}) },
        orderBy: { createdAt: "asc" },
      });
    return { tenantId: tenant.id, userId: user.id, supplierId: supplier.id, bill, run, rows };
  }

  it("T17: voiding a RECEIVED bill writes supplier-bill.voided every time, before and after in full", async () => {
    const w = await world("void");
    const b = await w.bill("1", { status: "RECEIVED", totalOwed: 500, received: true });

    await w.run(() => bills.voidBill(b.id, w.userId));

    const rows = await w.rows("supplier-bill.voided");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      userId: w.userId,
      entityType: "VendorBill",
      entityId: b.id,
      meta: {
        v: 1,
        via: "STAFF",
        before: { status: "RECEIVED", total: 500, totalPaid: 0 },
        after: { status: "VOID", total: 500, totalPaid: 0 },
        refs: [{ type: "VendorBill", id: b.id, label: b.billNumber }],
      },
    });
  });

  it("voiding a draft that drew supplier credit: the void row, and the credit hand-back on the credit", async () => {
    const w = await world("void-credit");
    const b = await w.bill("1", { status: "DRAFT", totalOwed: 500 });
    const credit = await prisma.supplierCredit.create({
      data: {
        supplierId: w.supplierId,
        amount: 50,
        balance: 0,
        method: "CASH",
        tenantId: w.tenantId,
      },
    });
    const draw = await prisma.billPayment.create({
      data: {
        vendorBillId: b.id,
        amount: 50,
        method: "CREDIT_NOTE",
        supplierCreditId: credit.id,
        tenantId: w.tenantId,
      },
    });
    await prisma.vendorBill.update({ where: { id: b.id }, data: { totalPaid: 50 } });

    await w.run(() => bills.voidBill(b.id, w.userId));

    expect((await w.rows("supplier-bill.voided"))[0].meta).toMatchObject({
      before: { status: "DRAFT", total: 500, totalPaid: 50 },
      after: { status: "VOID", total: 500, totalPaid: 0 },
    });
    const back = await w.rows("supplier-credit.refunded");
    expect(back).toHaveLength(1);
    expect(back[0]).toMatchObject({
      entityType: "SupplierCredit",
      entityId: credit.id,
      meta: {
        before: { balance: 0 },
        after: { balance: 50 },
        refs: [
          { type: "VendorBill", id: b.id },
          { type: "BillPayment", id: draw.id },
        ],
      },
    });
  });

  it("T18: bulk-deleting 3 draft bills writes 3 supplier-bill.deleted rows, each named by its number", async () => {
    const w = await world("bulk");
    const made = [
      await w.bill("1", { status: "DRAFT", totalOwed: 10 }),
      await w.bill("2", { status: "DRAFT", totalOwed: 20 }),
      await w.bill("3", { status: "DRAFT", totalOwed: 30 }),
    ];

    await w.run(() =>
      bills.bulkDelete(
        made.map((b) => b.id),
        w.userId,
      ),
    );

    const rows = await w.rows("supplier-bill.deleted");
    expect(rows).toHaveLength(3);
    for (const b of made) {
      const row = rows.find((r) => r.entityId === b.id);
      expect(row).toMatchObject({
        userId: w.userId,
        meta: {
          before: { status: "DRAFT", total: Number(b.totalOwed), totalPaid: 0 },
          after: null,
          refs: [{ type: "VendorBill", id: b.id, label: b.billNumber }],
        },
      });
    }
  });

  it("deleting one draft bill writes one supplier-bill.deleted row", async () => {
    const w = await world("delete");
    const b = await w.bill("1", { status: "DRAFT", totalOwed: 75 });
    await w.run(() => bills.delete(b.id, w.userId));
    const rows = await w.rows("supplier-bill.deleted");
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toMatchObject({ before: { status: "DRAFT", total: 75 }, after: null });
  });

  it("W-3628: a paid bill takes a new due date, terms and note; stock, payments and credit stay as they were", async () => {
    const w = await world("details");
    const b = await w.bill("1", { status: "RECEIVED", totalOwed: 500, received: true });
    await prisma.billPayment.create({
      data: { vendorBillId: b.id, amount: 500, method: "CASH", tenantId: w.tenantId },
    });
    await prisma.supplierCredit.create({
      data: {
        supplierId: w.supplierId,
        amount: 50,
        balance: 50,
        method: "CASH",
        tenantId: w.tenantId,
      },
    });
    const product = await prisma.product.create({
      data: {
        name: "Acme Cola",
        sku: `W3628-${RUN}`,
        pricePerUnit: 1,
        unit: "each",
        tenantId: w.tenantId,
      },
    });
    await prisma.stockMovement.create({
      data: {
        productId: product.id,
        type: "PURCHASE",
        quantity: 5,
        reference: b.billNumber,
        tenantId: w.tenantId,
      },
    });
    await prisma.vendorBill.update({
      where: { id: b.id },
      data: { status: "PAID", totalPaid: 500, dueDate: new Date("2027-01-05T00:00:00.000Z") },
    });
    const where = { tenantId: w.tenantId };
    const rest = async () =>
      JSON.stringify([
        await prisma.stockMovement.findMany({ where }),
        await prisma.billPayment.findMany({ where }),
        await prisma.supplierCredit.findMany({ where }),
        await prisma.product.findMany({ where }),
        await prisma.vendorBill.findMany({
          where,
          select: { status: true, totalOwed: true, totalPaid: true, billDate: true },
        }),
      ]);
    const before = await rest();
    const typed = { dueDate: "2027-01-20", termsLabel: "Net 30", notes: "Call Acme first" };

    await w.run(() => bills.update(b.id, typed, w.userId));
    await w.run(() => bills.update(b.id, typed, w.userId)); // the same again: no second row

    expect(await rest()).toBe(before);
    expect(await prisma.vendorBill.findUnique({ where: { id: b.id } })).toMatchObject({
      ...typed,
      dueDate: new Date("2027-01-20T00:00:00.000Z"),
    });
    const rows = await w.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "supplier-bill.details-edited",
      userId: w.userId,
      entityId: b.id,
      meta: {
        before: { status: "PAID", dueDate: "2027-01-05", termsLabel: null, notes: null },
        after: { status: "PAID", ...typed },
      },
    });
  });

  it("reverting a RECEIVED bill to draft writes supplier-bill.reverted", async () => {
    const w = await world("revert");
    const b = await w.bill("1", { status: "RECEIVED", totalOwed: 500, received: true });
    await w.run(() => bills.revertToDraft(b.id, w.userId));
    const rows = await w.rows("supplier-bill.reverted");
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toMatchObject({
      before: { status: "RECEIVED", total: 500, totalPaid: 0 },
      after: { status: "DRAFT", total: 500, totalPaid: 0 },
    });
  });

  it("a $200 payment on a $500 bill writes supplier-bill.payment-recorded with the payment as a ref", async () => {
    const w = await world("pay");
    const b = await w.bill("1", { status: "RECEIVED", totalOwed: 500, received: true });
    await w.run(() => bills.recordPayment(b.id, { amount: 200, method: "CHECK" }, w.userId));
    const payment = await prisma.billPayment.findFirstOrThrow({ where: { vendorBillId: b.id } });
    const rows = await w.rows("supplier-bill.payment-recorded");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      userId: w.userId,
      meta: {
        before: { status: "RECEIVED", total: 500, totalPaid: 0 },
        after: { status: "PARTIAL", total: 500, totalPaid: 200 },
        refs: [
          { type: "VendorBill", id: b.id, label: b.billNumber },
          { type: "BillPayment", id: payment.id },
        ],
      },
    });
  });

  it("a $700 supplier payment over two bills is ONE supplier-payment.recorded row, the $100 excess credit a ref", async () => {
    const w = await world("supplier-pay");
    const b1 = await w.bill("1", { status: "RECEIVED", totalOwed: 500, received: true });
    const b2 = await w.bill("2", { status: "RECEIVED", totalOwed: 100, received: true });
    await w.run(() =>
      bills.recordSupplierPayment(
        {
          supplierId: w.supplierId,
          totalAmount: 700,
          method: "CHECK",
          allocations: [
            { vendorBillId: b1.id, amount: 500 },
            { vendorBillId: b2.id, amount: 100 },
          ],
        } as never,
        w.userId,
      ),
    );
    const rows = await w.rows();
    expect(rows.map((r) => r.action)).toEqual(["supplier-payment.recorded"]);
    const credit = await prisma.supplierCredit.findFirstOrThrow({
      where: { tenantId: w.tenantId },
    });
    const refs = (rows[0].meta as { refs: { type: string; id: string }[] }).refs;
    expect(rows[0]).toMatchObject({
      entityType: "Supplier",
      entityId: w.supplierId,
      meta: { before: null, after: { amount: 700, allocated: 600, excess: 100 } },
    });
    expect(refs.filter((r) => r.type === "VendorBill").map((r) => r.id)).toEqual([b1.id, b2.id]);
    expect(refs.filter((r) => r.type === "BillPayment")).toHaveLength(2);
    expect(refs.filter((r) => r.type === "SupplierCredit").map((r) => r.id)).toEqual([credit.id]);
  });

  it("a new bill that draws $60 of a $100 supplier credit writes supplier-credit.applied, 100 → 40", async () => {
    const w = await world("credit-apply");
    const credit = await prisma.supplierCredit.create({
      data: {
        supplierId: w.supplierId,
        amount: 100,
        balance: 100,
        method: "CASH",
        tenantId: w.tenantId,
      },
    });
    const product = await prisma.product.create({
      data: {
        name: `Widget ${w.tenantId.slice(0, 6)}`,
        unit: "ea",
        pricePerUnit: 10,
        currentStock: 0,
        averageCost: 2,
        costingMethod: "AVCO",
        tenantId: w.tenantId,
      },
    });
    const created: { id: string; billNumber: string } = await w.run(
      () =>
        bills.create(
          {
            supplierId: w.supplierId,
            billDate: "2026-09-01",
            items: [{ productId: product.id, description: "Line", qty: 6, unitCost: 10 }],
          } as never,
          w.userId,
        ) as Promise<any>,
    );
    const draw = await prisma.billPayment.findFirstOrThrow({ where: { vendorBillId: created.id } });
    const rows = await w.rows("supplier-credit.applied");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      userId: w.userId,
      entityType: "SupplierCredit",
      entityId: credit.id,
      meta: {
        before: { balance: 100 },
        after: { balance: 40 },
        refs: [
          { type: "VendorBill", id: created.id, label: created.billNumber },
          { type: "BillPayment", id: draw.id },
        ],
      },
    });
  });

  it("payment-to-credit keeps its action and old keys (extra) and gains before/after and refs", async () => {
    const w = await world("move");
    const b = await w.bill("1", { status: "PARTIAL", totalOwed: 500, received: true });
    const p = await prisma.billPayment.create({
      data: { vendorBillId: b.id, amount: 200, method: "CHECK", tenantId: w.tenantId },
    });
    await prisma.vendorBill.update({ where: { id: b.id }, data: { totalPaid: 200 } });
    const out = await w.run(() => bills.movePaymentToSupplierCredit(b.id, p.id, w.userId));
    const rows = await w.rows("vendor-bill.payment-moved-to-credit");
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toMatchObject({
      v: 1,
      before: { status: "PARTIAL", total: 500, totalPaid: 200 },
      after: { status: "RECEIVED", total: 500, totalPaid: 0 },
      refs: [
        { type: "VendorBill", id: b.id, label: b.billNumber },
        { type: "BillPayment", id: p.id },
        { type: "SupplierCredit", id: out.supplierCredit.id },
      ],
      extra: {
        billNumber: b.billNumber,
        paymentId: p.id,
        supplierCreditId: out.supplierCredit.id,
        amount: 200,
        statusBefore: "PARTIAL",
        statusAfter: "RECEIVED",
      },
    });
  });
});
