/**
 * W-2482, real Postgres: one `assignToVariants` call with TWO new variant names. Both are created and the parent
 * falls by the total, each variant's stock matching its movement rows; when the second name is already taken,
 * nothing is created and the parent keeps its stock. Throwaway `qa-w2482-<run>` tenant, dummy data. DB lane.
 */
import { randomUUID } from "crypto";
import { Test, TestingModule } from "@nestjs/testing";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-2482: two new variant names in one split", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let service: InventoryService;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w2482-${run}`, "variant-assign-two-names.db.spec.ts");
  let tenantId = "";
  let userId = "";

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
        {
          provide: FeatureConfigService,
          useValue: { getEffectiveMode: jest.fn().mockResolvedValue("on") },
        },
      ],
    }).compile();
    service = module.get(InventoryService);
    tenantId = (await prisma.tenant.create({ data: { slug, name: `acme ${slug}` } })).id;
    userId = (
      await prisma.user.create({
        data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId },
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      await prisma.stockLot.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.stockMovement.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.product
        .deleteMany({ where: { tenantId, parentProductId: { not: null } } })
        .catch(() => undefined);
      await prisma.product.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.trackedCategory.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.user.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    }
    await prisma?.$disconnect();
  }, 120_000);

  const family = (label: string) =>
    prisma.product.create({
      data: {
        tenantId,
        name: `Acme ${label} ${run}`,
        sku: `FAM-${label}-${run}`,
        unit: "each",
        pricePerUnit: "10.00",
        priceTier2: "9.50",
        priceTier3: "9.00",
        priceTier4: "8.50",
        priceTier5: "8.00",
        currentStock: 20,
        averageCost: 4,
      },
    });

  const split = (parentProductId: string, names: [string, number][]) =>
    tenantCtx.run(tenantId, () =>
      service.assignToVariants(
        {
          parentProductId,
          assignments: names.map(([name, qty]) => ({ newVariant: { name }, qty })),
        } as any,
        userId,
      ),
    );

  const stockOf = async (id: string) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id } })).currentStock);
  const movementsOf = async (productId: string) =>
    (await prisma.stockMovement.findMany({ where: { tenantId, productId } })).map((m) => ({
      quantity: Number(m.quantity),
      stockAfter: Number(m.stockAfter),
      reference: m.reference,
    }));

  it("W-4043: both new variants take the main's own mark, else the one its active variants share", async () => {
    const { id: type } = await prisma.trackedCategory.create({
      data: { tenantId, name: "Tobacco" },
    });
    const TOBACCO = { isTobacco: true, trackedCategoryId: type };
    const PLAIN = { isTobacco: false, trackedCategoryId: null };
    for (const [label, main, variant] of [
      ["MP", TOBACCO, PLAIN],
      ["PT", PLAIN, TOBACCO],
    ] as const) {
      const { id } = await family(label);
      await prisma.product.update({ where: { id }, data: main });
      const old = { name: `Old ${label} ${run}`, unit: "each", pricePerUnit: "10.00" };
      await prisma.product.create({ data: { tenantId, parentProductId: id, ...old, ...variant } });
      await split(id, [
        ["New", 2],
        ["Next", 1],
      ]);
      const made = await prisma.product.findMany({
        where: { tenantId, parentProductId: id, variantName: { in: ["New", "Next"] } },
        select: { isTobacco: true, trackedCategoryId: true },
      });
      expect(made).toEqual([TOBACCO, TOBACCO]);
    }
  });

  it("creates both variants, takes the total off the parent and reconciles each ledger", async () => {
    const parent = await family("both");

    const result = await split(parent.id, [
      ["Red", 5],
      ["Blue", 7],
    ]);

    const children = await prisma.product.findMany({
      where: { tenantId, parentProductId: parent.id },
      orderBy: { variantName: "asc" },
    });
    expect(children.map((c) => [c.variantName, Number(c.currentStock)])).toEqual([
      ["Blue", 7],
      ["Red", 5],
    ]);
    expect(await stockOf(parent.id)).toBe(8);
    const { reference } = result;
    expect(await movementsOf(parent.id)).toEqual([{ quantity: -12, stockAfter: 8, reference }]);
    expect(await movementsOf(children[0].id)).toEqual([{ quantity: 7, stockAfter: 7, reference }]);
    expect(await movementsOf(children[1].id)).toEqual([{ quantity: 5, stockAfter: 5, reference }]);
  }, 60_000);

  it("creates nothing and leaves the parent alone when the second name is taken", async () => {
    const parent = await family("taken");
    await prisma.product.create({
      data: {
        tenantId,
        name: "Blue",
        variantName: "Blue",
        sku: `VAR-taken-${run}`,
        unit: "each",
        parentProductId: parent.id,
        pricePerUnit: "10.00",
        currentStock: 0,
      },
    });

    await expect(
      split(parent.id, [
        ["Red", 5],
        ["Blue", 7],
      ]),
    ).rejects.toThrow(/already exists/);

    const children = await prisma.product.findMany({
      where: { tenantId, parentProductId: parent.id },
    });
    expect(children.map((c) => c.variantName)).toEqual(["Blue"]);
    expect(await stockOf(parent.id)).toBe(20);
    expect(await prisma.stockMovement.count({ where: { tenantId, productId: parent.id } })).toBe(0);
  }, 60_000);
});
