/**
 * B1580 (PR-4a, import-stock live ruling 2026-12-02), NEED-DB: what a products-import Rate write does to the price
 * tiers, against the REAL ProductsService write. The preview must list every tier the write moves and warn on any tier
 * it leaves above the Rate; the write itself is unchanged. Throwaway `qa-*` tenant, family pricing off (a Family file
 * refuses otherwise), units_prices_v2 off.
 *
 * Run: RUN_DB_SPECS=1 DATABASE_URL=<local> npx jest -c jest.db.config.js import-price-ladder
 */
import { Test, TestingModule } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "crypto";
import { ImportService } from "./import.service";
import { ProductFamilyImportService } from "./product-family-import.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { CustomersService } from "../customers/customers.service";
import { NumberingService } from "./numbering.service";
import { ExternalRefService } from "./external-ref.service";
import { ProductsService } from "../products/products.service";
import { UnitsPricesV2FlagCache } from "../products/new-product-tiers";
import { ProductFamiliesService } from "../products/product-families.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { AuditService } from "../audit/audit.service";
import { StorageService } from "../storage/storage.service";
import { AddonService } from "../billing/addon.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { MeterService } from "../billing/meter.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { EmailService } from "../email/email.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = `TIER${randomUUID().slice(0, 8)}`;

describeDb("B1580: a products-import Rate write and the tiers it leaves (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let importService: ImportService;
  let tenantId: string;
  const pricingMode = "off";
  let unitsV2On = false; // flag.units_prices_v2, per test
  let productsService: ProductsService;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    const slug = assertTestTenant(`qa-${RUN.toLowerCase()}`, "import-price-ladder.db.spec.ts");
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    tenantId = (await prisma.tenant.create({ data: { slug, name: `B1580 ${slug}` } })).id;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ImportService,
        ProductFamilyImportService,
        ProductFamiliesService,
        NumberingService,
        ExternalRefService,
        ProductsService,
        CustomersService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: FeatureConfigService,
          useValue: { getEffectiveMode: jest.fn(async () => pricingMode) },
        },
        { provide: EntitlementAuthority, useValue: { can: jest.fn().mockResolvedValue(true) } },
        { provide: FeatureOverrideService, useValue: { get: jest.fn().mockResolvedValue(null) } },
        { provide: VendorBillsService, useValue: { create: jest.fn(), receive: jest.fn() } },
        {
          provide: SellingRestrictionsService,
          useValue: {
            checkLinesSellable: jest.fn().mockResolvedValue({ outcome: "ALLOW", reasons: [] }),
          },
        },
        { provide: StorageService, useValue: {} },
        { provide: AddonService, useValue: { hasAddon: jest.fn().mockResolvedValue(true) } },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: EntitlementsService,
          useValue: {
            hasFlag: jest.fn(async (_t: string, k: string) =>
              k === "flag.units_prices_v2" ? unitsV2On : true,
            ),
          },
        },
        { provide: PlanCatalogService, useValue: { upgradeTargetForFlag: jest.fn() } },
        {
          provide: RouteFlowGateway,
          useValue: { emitProductUpdated: jest.fn(), emitCatalogChanged: jest.fn() },
        },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(null) } },
        { provide: MeterService, useValue: { read: jest.fn().mockResolvedValue(0) } },
        { provide: CommissionEngineService, useValue: {} },
        { provide: RegulatedLedgerService, useValue: { reverseInvoiceEntries: jest.fn() } },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
      ],
    }).compile();
    importService = module.get(ImportService);
    productsService = module.get(ProductsService);
  });

  afterAll(async () => {
    if (tenantId) {
      await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => {});
      // variants first (parent FK), then everything else of the throwaway tenant
      await prisma.product
        .deleteMany({ where: { tenantId, parentProductId: { not: null } } })
        .catch(() => {});
      await prisma.product.deleteMany({ where: { tenantId } }).catch(() => {});
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    }
    await prisma?.$disconnect();
  });

  const seed = (sku: string, name: string, over: Record<string, unknown> = {}) =>
    prisma.product.create({
      data: {
        tenantId,
        name,
        sku,
        unit: "each",
        pricePerUnit: "5.00",
        currentStock: 40,
        ...over,
      } as never,
    });
  const run = (csv: string, dryRun = false) =>
    tenantCtx.run(tenantId, () =>
      importService.importProducts(Buffer.from(csv), "user-1", { dryRun, fileName: "fam.csv" }),
    );

  const tiers = (id: string) =>
    prisma.product.findUniqueOrThrow({
      where: { id },
      select: {
        pricePerUnit: true,
        priceTier2: true,
        priceTier3: true,
        priceTier4: true,
        priceTier5: true,
      },
    });
  const bySku = (sku: string) => prisma.product.findFirstOrThrow({ where: { tenantId, sku } });
  /** A FAMILY whose tier 2 (25.00) is set BEFORE any variant is created (S4's fixture order). */
  const family = (name: string) =>
    seed(`${name}-F`, name, { kind: "FAMILY", pricePerUnit: "30.00", priceTier2: "25.00" });
  const newVariant = (fam: string, variant: string, sku: string, rate: string, tier2 = "") =>
    run(
      "Family,Variant Name,SKU,Rate,Price Tier 2\n" + `${fam},${variant},${sku},${rate},${tier2}\n`,
    );

  it("new variant, Rate below the family tier 2: the preview lists the inherited tier and the warning names both figures", async () => {
    const fam = `${RUN} Vape A`;
    await family(fam);
    const file = `Family,Variant Name,SKU,Rate\n${fam},Mango,${RUN}-MANGO,20.00\n`;

    const preview = await run(file, true);
    expect(preview.rows[0].changes?.priceTier2).toEqual({ from: null, to: 25 });
    expect(preview.rows[0].warnings).toEqual([
      expect.stringContaining("Price Tier 2 will be 25.00, above the Rate 20.00"),
    ]);

    // the write is unchanged, and it is what the preview said
    await run(file);
    const mango = await bySku(`${RUN}-MANGO`);
    expect([Number(mango.pricePerUnit), Number(mango.priceTier2)]).toEqual([20, 25]);
  });

  it("variant Rate cut below its own tier 2: the same warning, and tier 2 is not listed as moving", async () => {
    const fam = `${RUN} Vape B`;
    await family(fam);
    await newVariant(fam, "Mint", `${RUN}-MINT`, "35.00", "32.00");
    const mint = await bySku(`${RUN}-MINT`);
    expect(Number(mint.priceTier2)).toBe(32); // its own, not the family's 25.00

    const file = `SKU,Rate\n${RUN}-MINT,22.00\n`;
    const preview = await run(file, true);
    expect(preview.rows[0].changes).toEqual({ pricePerUnit: { from: expect.anything(), to: 22 } });
    expect(preview.rows[0].warnings).toEqual([
      expect.stringContaining("Price Tier 2 will be 32.00, above the Rate 22.00"),
    ]);

    await run(file);
    expect(Number((await tiers(mint.id)).priceTier2)).toBe(32);
  });

  it("variant tier still at the family value, Rate changed: the preview lists every tier that moves, as the write moves it", async () => {
    const fam = `${RUN} Vape C`;
    await family(fam); // tier 2 = 25.00 BEFORE the variant exists
    await newVariant(fam, "Berry", `${RUN}-BERRY`, "30.00");
    const berry = await bySku(`${RUN}-BERRY`);
    expect([Number(berry.pricePerUnit), Number(berry.priceTier2)]).toEqual([30, 25]); // follows the family

    const file = `SKU,Rate\n${RUN}-BERRY,22.00\n`;
    const preview = await run(file, true);
    expect(preview.rows[0].changes).toEqual({
      pricePerUnit: { from: expect.anything(), to: 22 },
      priceTier2: { from: 25, to: 22 }, // at the family's 25.00
      priceTier3: { from: 30, to: 22 }, // Auto: read the old Rate, now stored at the new one
      priceTier4: { from: 30, to: 22 },
      priceTier5: { from: 30, to: 22 },
    });
    expect(preview.rows[0].warnings ?? []).toEqual([]);

    await run(file);
    const after = await tiers(berry.id);
    expect(
      [
        after.pricePerUnit,
        after.priceTier2,
        after.priceTier3,
        after.priceTier4,
        after.priceTier5,
      ].map(Number),
    ).toEqual([22, 22, 22, 22, 22]);
  });

  it("flag.units_prices_v2 ON, Rate changed: the preview lists the tiers as the write stores them (Auto, 0.00), never 22 over a stored 0.00", async () => {
    const fam = `${RUN} Vape D`;
    await family(fam);
    await newVariant(fam, "Mango", `${RUN}-MANGO-FLAG`, "30.00");
    const mango = await bySku(`${RUN}-MANGO-FLAG`);
    unitsV2On = true;
    (productsService as any).unitsPricesV2 = new UnitsPricesV2FlagCache(); // the flag read is cached per tenant
    try {
      const file = `SKU,Rate
${RUN}-MANGO-FLAG,22.00
`;
      const preview = await run(file, true);
      await run(file);
      const after = await tiers(mango.id);
      const stored: Record<string, number> = {
        priceTier2: Number(after.priceTier2),
        priceTier3: Number(after.priceTier3),
        priceTier4: Number(after.priceTier4),
        priceTier5: Number(after.priceTier5),
      };
      expect(Number(after.pricePerUnit)).toBe(22);
      // the flag took effect: the tier that follows the Rate is stored blank (Auto), not at 22
      expect(stored.priceTier3).toBe(0);
      const shown = preview.rows[0].changes as Record<string, { to: number }>;
      const moved = Object.keys(shown).filter((c) => c !== "pricePerUnit");
      expect(moved.length).toBeGreaterThan(0);
      for (const col of moved) expect([col, shown[col].to]).toEqual([col, stored[col]]);
    } finally {
      unitsV2On = false;
      (productsService as any).unitsPricesV2 = new UnitsPricesV2FlagCache();
    }
  });
});
