/**
 * W-1482 E0: `getPurchaseOrder` returns only the live ESTIMATE charges of the caller's tenant. Runs the real Prisma
 * query (a mock accepts a relation that does not exist). Collected only by `jest.db.config.js` (`.db.spec.ts$`).
 * Every tenant is a throwaway `qa-po-charges-*` slug.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let seq = 0;
const slugOf = (label: string): string => {
  seq += 1;
  return assertTestTenant(
    `qa-po-charges-${RUN_SUFFIX}-${seq}-${label}`,
    "inventory.po-detail-charges.db.spec.ts",
  );
};

describeDb("PO detail read: expected charges, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let service: InventoryService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
      ],
    }).compile();
    service = module.get(InventoryService);
  });

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanup(tenantId).catch(() => undefined);
    }
    await prisma?.$disconnect();
  });

  async function cleanup(tenantId: string): Promise<void> {
    await prisma.purchaseOrderCharge.deleteMany({
      where: { tenantId, reversesChargeId: { not: null } },
    });
    await prisma.purchaseOrderCharge.deleteMany({ where: { tenantId } });
    await prisma.purchaseOrderItem.deleteMany({ where: { po: { tenantId } } });
    await prisma.purchaseOrder.deleteMany({ where: { tenantId } });
    await prisma.supplier.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  async function seedTenant(label: string) {
    const slug = slugOf(label);
    const tenant = await prisma.tenant.create({ data: { slug, name: `PO charges ${slug}` } });
    tenantIds.push(tenant.id);
    const supplier = await prisma.supplier.create({
      data: { name: `Supplier ${slug}`, tenantId: tenant.id },
    });
    return { tenantId: tenant.id, supplierId: supplier.id };
  }

  it("lists live ESTIMATE charges only: not voided, not reversed, not another tenant's", async () => {
    const a = await seedTenant("a");
    const b = await seedTenant("b");
    const po = await prisma.purchaseOrder.create({
      data: {
        poNumber: `PO-${RUN_SUFFIX}`,
        tenantId: a.tenantId,
        supplierId: a.supplierId,
        status: "SENT",
        totalAmount: "0",
      },
    });
    const mk = (over: Record<string, unknown>) =>
      prisma.purchaseOrderCharge.create({
        data: {
          id: randomUUID(),
          tenantId: a.tenantId,
          poId: po.id,
          kind: "ESTIMATE",
          amount: "10.00",
          ...over,
        } as never,
      });
    const live = await mk({ label: "Freight", amount: "12.50" });
    await mk({ label: "Voided", voidedAt: new Date() });
    const reversed = await mk({ label: "Reversed" });
    await mk({ label: "Reversal", reversesChargeId: reversed.id });
    // Same PO id, a different tenant's row: must never come back.
    await prisma.purchaseOrderCharge.create({
      data: {
        id: randomUUID(),
        tenantId: b.tenantId,
        poId: po.id,
        kind: "ESTIMATE",
        amount: "99.00",
        label: "Foreign",
      },
    });

    const res: any = await tenantCtx.run(a.tenantId, () => service.getPurchaseOrder(po.id));
    expect(res.charges.map((c: any) => c.label)).toEqual(["Freight"]);
    expect(res.charges[0]).toMatchObject({
      id: live.id,
      amount: 12.5,
      taxAmount: 0,
      kind: "ESTIMATE",
    });
  });
});
