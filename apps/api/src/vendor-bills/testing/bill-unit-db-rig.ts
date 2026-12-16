/**
 * W-2213 P2: the one real-Postgres rig for the bill-unit DB specs (receive, revert, last-units).
 * Throwaway `qa-w2213-*` tenants (assertTestTenant), one world per test, removed in `cleanup`.
 */
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InventoryService } from "../../inventory/inventory.service";
import { VendorBillsService } from "../vendor-bills.service";
import { PrismaService } from "../../prisma/prisma.service";
import { TenantContextService } from "../../tenant/tenant-context.service";
import { StockAlertService } from "../../stock-alerts/stock-alert.service";
import { PlatformConfigService } from "../../platform-admin/platform-config.service";
import { SystemConfigService } from "../../system-config/system-config.service";
import { DuplicateMatchService } from "../../import/duplicate-match.service";
import { StorageService } from "../../storage/storage.service";
import { ProductAliasService } from "../../import/product-alias.service";
import { requireLocalDatabaseUrl } from "../../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);

export interface BillUnitWorld {
  tenantId: string;
  userId: string;
  supplierId: string;
  productId: string;
}

export async function setupBillUnitRig() {
  requireLocalDatabaseUrl();
  const tenantCtx = new TenantContextService();
  const prisma = new PrismaService(tenantCtx);
  await prisma.$connect();
  const module = await Test.createTestingModule({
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
  const bills = module.get(VendorBillsService);
  const tenantIds: string[] = [];
  let seq = 0;

  /** A tenant with one supplier and one product: unit "ea", `unitsPerBox` 5, 20 pieces at 9.0000. */
  async function seedWorld(label: string, unitsPerBox: number | null = 5): Promise<BillUnitWorld> {
    seq += 1;
    const slug = assertTestTenant(`qa-w2213-${RUN_SUFFIX}-${seq}-${label}`, "bill-unit");
    const tenant = await prisma.tenant.create({ data: { slug, name: `Bill unit ${slug}` } });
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
    const product = await prisma.product.create({
      data: {
        name: `Widget ${slug}`,
        unit: "ea",
        unitsPerBox,
        pricePerUnit: 10,
        currentStock: 20,
        averageCost: 9,
        costingMethod: "AVCO",
        tenantId: tenant.id,
      },
    });
    return { tenantId: tenant.id, userId: user.id, supplierId: supplier.id, productId: product.id };
  }

  const inTenant = <T>(w: BillUnitWorld, fn: () => Promise<T>) => tenantCtx.run(w.tenantId, fn);
  const line = (w: BillUnitWorld, over: Record<string, unknown> = {}) => ({
    productId: w.productId,
    description: "Widget",
    qty: 10,
    unitCost: 50,
    ...over,
  });
  const createBill = async (w: BillUnitWorld, items: unknown[], billDate = "2026-01-15") =>
    (await inTenant(w, () =>
      bills.create({ supplierId: w.supplierId, billDate, items } as never, w.userId),
    )) as any;
  const receive = (w: BillUnitWorld, id: string) =>
    inTenant(w, () => bills.receive(id, undefined, w.userId) as Promise<any>);
  const product = async (w: BillUnitWorld) => {
    const p = await prisma.product.findUniqueOrThrow({ where: { id: w.productId } });
    return { stock: Number(p.currentStock), averageCost: Number(p.averageCost) };
  };

  async function cleanup() {
    for (const tenantId of tenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await (async () => {
        const ids = (
          await prisma.vendorBill.findMany({ where: { tenantId }, select: { id: true } })
        ).map((b) => b.id);
        await prisma.billPayment.deleteMany({ where: { vendorBillId: { in: ids } } });
        await prisma.vendorBillItem.deleteMany({ where: { vendorBillId: { in: ids } } });
        await prisma.vendorBill.deleteMany({ where: { tenantId } });
        await prisma.auditLog.deleteMany({ where: { tenantId } });
        await prisma.stockLot.deleteMany({ where: { tenantId } });
        await prisma.stockMovement.deleteMany({ where: { tenantId } });
        await prisma.product.deleteMany({ where: { tenantId } });
        await prisma.supplierCredit.deleteMany({ where: { tenantId } });
        await prisma.supplier.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.tenant.delete({ where: { id: tenantId } });
      })().catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.error(`bill-unit rig cleanup failed for tenant ${tenantId}:`, e);
      });
    }
    await prisma.$disconnect();
  }

  return { prisma, bills, seedWorld, inTenant, line, createBill, receive, product, cleanup };
}
