/**
 * W-2207 PR 4, real Postgres, throwaway `qa-*` tenant, dummy data. A Set cost that names its unit (`per` pack,
 * `expectedFactor` 5) races a pack-size change (5 to 10). The cost write waits on the product row lock; once the pack
 * change commits it reads the pack as it is NOW, so the figure is never converted at the old size: it answers
 * 409 COST_UNIT_STALE and writes nothing. DB lane.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { ConflictException } from "@nestjs/common";
import { randomUUID } from "crypto";
import { Client } from "pg";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-2207 set cost racing a pack-size change: real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let inventory: InventoryService;
  let tenantId: string;
  let userId: string;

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
    inventory = module.get(InventoryService);
    const slug = assertTestTenant(`qa-w2207p4-${RUN}`, "set-cost-per.db.spec.ts");
    const t = await prisma.tenant.create({ data: { slug, name: `acme ${slug}` } });
    tenantId = t.id;
    userId = (
      await prisma.user.create({
        data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId },
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    try {
      await prisma.auditLog.deleteMany({ where: { tenantId } });
      await prisma.stockLot.deleteMany({ where: { tenantId } });
      await prisma.stockMovement.deleteMany({ where: { tenantId } });
      await prisma.product.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(`W-2207 PR4 spec cleanup failed for tenant ${tenantId}:`, e);
    }
    await prisma?.$disconnect();
  }, 120_000);

  const seed = (name: string) =>
    prisma.product.create({
      data: {
        tenantId,
        name,
        unit: "Box",
        unitsPerBox: 5,
        pricePerUnit: 15,
        currentStock: 10,
        averageCost: 2,
        costingMethod: "AVCO",
      } as never,
    });
  const setCost = (id: string, dto: Record<string, unknown>) =>
    tenantCtx.run(tenantId, () => inventory.setCostBasis(id, dto as never, userId));
  const avg = async (id: string) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id } })).averageCost);

  it("control: with no pack change the box cost converts at the pack (12 a box of 5 = 2.4)", async () => {
    const p = await seed("control");
    await setCost(p.id, { unitCost: 12, per: "pack", expectedFactor: 5 });
    expect(await avg(p.id)).toBe(2.4);
  });

  it("a pack change that commits first: the cost write gets 409 COST_UNIT_STALE and writes nothing", async () => {
    const p = await seed("race");
    const other = new Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    try {
      await other.query("BEGIN");
      await other.query('SELECT "id" FROM "Product" WHERE "id" = $1 FOR UPDATE', [p.id]);
      await other.query('UPDATE "Product" SET "unitsPerBox" = 10 WHERE "id" = $1', [p.id]);
      const racing = setCost(p.id, { unitCost: 12, per: "pack", expectedFactor: 5 }).catch(
        (e: unknown) => e,
      );
      await new Promise((r) => setTimeout(r, 700)); // the cost write is queued behind the pack change's row lock
      await other.query("COMMIT");
      const result = await racing;
      expect(result).toBeInstanceOf(ConflictException);
      expect((result as ConflictException).getResponse()).toMatchObject({
        code: "COST_UNIT_STALE",
      });
    } finally {
      await other.end();
    }
    expect(await avg(p.id)).toBe(2);
    expect(await prisma.stockMovement.count({ where: { productId: p.id } })).toBe(0);
  });
});
