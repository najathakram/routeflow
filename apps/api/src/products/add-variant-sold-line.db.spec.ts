/**
 * W-4040 on a real Postgres, throwaway `qa-*` tenants: what `POST /products` stores for the body the line under a sold
 * product sends (web: page.variant-line.test.tsx pins that body), and that the sold product itself is not written.
 * Run by the DB lane (`npm run local:test:db`).
 */
import { INestApplication } from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import request from "supertest";
import { ProductsController } from "./products.controller";
import { ProductsService } from "./products.service";
import { ProductsExportService } from "./products-export.service";
import { ProductOpenOrdersService } from "./product-open-orders.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { PlanFlagGuard } from "../billing/plan-flag.guard";
import { AuditService } from "../audit/audit.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { TenantInterceptor } from "../tenant/tenant.interceptor";
import { StorageService } from "../storage/storage.service";
import { AddonService } from "../billing/addon.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const MAIN_PRICES = ["24", "22", "21", "20", "19"];
const LEVELS = ["pricePerUnit", "priceTier2", "priceTier3", "priceTier4", "priceTier5"] as const;

describeDb("W-4040: a variant added by the line under a sold product (real Postgres)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let mixedPacks = "off";
  let tenantId = "";
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    const ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const moduleRef = await Test.createTestingModule({
      controllers: [ProductsController],
      providers: [
        ProductsService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        { provide: TenantContextService, useValue: ctx },
        // Not read by the route under test.
        { provide: ProductsExportService, useValue: {} },
        { provide: ProductOpenOrdersService, useValue: {} },
        { provide: StorageService, useValue: { presignedUrls: jest.fn(async () => []) } },
        { provide: AddonService, useValue: { hasAddon: jest.fn(async () => false) } },
        {
          provide: SystemConfigService,
          useValue: { get: jest.fn(async () => null), getAll: jest.fn(async () => ({})) },
        },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn(async () => false) } },
        {
          provide: FeatureConfigService,
          useValue: { getEffectiveMode: jest.fn(async () => mixedPacks) },
        },
        { provide: FeatureOverrideService, useValue: { get: jest.fn(async () => null) } },
        entitlementAuthorityFromEntitlements,
        {
          provide: PlanCatalogService,
          useValue: { upgradeTargetForFlag: jest.fn(async () => null) },
        },
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: jest.fn() } },
        { provide: APP_INTERCEPTOR, useClass: TenantInterceptor },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (c: any) => {
          c.switchToHttp().getRequest().user = { tenantId, role: "TENANT_ADMIN" };
          return true;
        },
      })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlanFlagGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(buildGlobalValidationPipe());
    await listenOnLoopback(app);
  });

  afterAll(async () => {
    await app?.close();
    for (const id of createdTenantIds) {
      // Best-effort: a failed cleanup must never mask a test's own result.
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(id).catch(() => undefined);
    }
    await prisma?.$disconnect();
  });

  async function cleanupTenant(id: string): Promise<void> {
    await prisma.auditLog.deleteMany({ where: { tenantId: id } });
    await prisma.product.deleteMany({
      where: { tenantId: id, parentProductId: { not: null } },
    });
    await prisma.product.deleteMany({ where: { tenantId: id } });
    await prisma.tenant.delete({ where: { id } });
  }

  /** A fresh tenant with "Acme Soda": sold itself, 24.00, levels 22 to 19, box of 12, 7 in stock. */
  async function seedMain(levels: string[] = MAIN_PRICES) {
    const slug = assertTestTenant(
      `qa-w4040-${randomUUID().slice(0, 8)}`,
      "add-variant-sold-line.db.spec.ts",
    );
    tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    createdTenantIds.push(tenantId);
    return prisma.product.create({
      data: {
        tenantId,
        name: "Acme Soda",
        unit: "each",
        unitsPerBox: 12,
        category: "Drinks",
        currentStock: 7,
        ...Object.fromEntries(LEVELS.map((column, i) => [column, levels[i]])),
      } as never,
    });
  }

  /** The line's body, as the web test pins it. */
  const lineBody = (
    parentProductId: string,
    name: string,
    [pricePerUnit, priceTier2, priceTier3, priceTier4, priceTier5]: string[],
    codes: { sku?: string; barcode?: string } = {},
  ) => ({
    name,
    parentProductId,
    variantName: name,
    ...(codes.sku ? { sku: codes.sku } : {}),
    unit: "each",
    pricePerUnit,
    priceTier2,
    priceTier3,
    priceTier4,
    priceTier5,
    category: "Drinks",
    ...(codes.barcode ? { barcode: codes.barcode } : {}),
  });
  const post = (body: object) => request(app.getHttpServer()).post("/products").send(body);
  const read = (id: string) => prisma.product.findUniqueOrThrow({ where: { id } });

  it.each([
    // row, family pricing, the main's prices, what the body carries, codes
    ["1: price untouched, off", "off", MAIN_PRICES, MAIN_PRICES, {}],
    ["2: a typed price, off", "off", MAIN_PRICES, ["5.00", "5.00", "5.00", "5.00", "5.00"], {}],
    ["3: a typed price, on", "on", MAIN_PRICES, ["5.00", "5.00", "5.00", "5.00", "5.00"], {}],
    ["4: price untouched, on", "on", MAIN_PRICES, MAIN_PRICES, {}],
    [
      "5: the main's levels are 0",
      "off",
      ["24", "0", "0", "0", "0"],
      ["24", "0", "0", "0", "0"],
      {},
    ],
    ["10: SKU equals barcode", "off", MAIN_PRICES, MAIN_PRICES, { sku: "0400", barcode: "0400" }],
  ] as const)("row %s", async (_row, mode, main, sent, codes) => {
    mixedPacks = mode;
    const parent = await seedMain([...main]);
    const res = await post(lineBody(parent.id, "Mint", [...sent], codes));
    expect({ status: res.status, message: res.body.message }).toEqual({ status: 201 });
    const row = await read(res.body.id);
    expect(LEVELS.map((column) => Number(row[column]))).toEqual(sent.map(Number));
    expect(row).toMatchObject({
      name: "Acme Soda - Mint",
      variantName: "Mint",
      parentProductId: parent.id,
      kind: "STANDARD",
      unit: "each",
      unitsPerBox: 12,
      category: "Drinks",
    });
    expect(Number(row.currentStock)).toBe(0);
    if ("sku" in codes) expect(row).toMatchObject({ sku: "0400", barcode: "0400" });
    else expect(row.sku).toMatch(/^MIN-[0-9A-F]{4}$/);
    expect(await read(parent.id)).toEqual(parent);
  });

  it("row 11: the first and a further variant write nothing on the sold product", async () => {
    mixedPacks = "off";
    const parent = await seedMain();
    for (const name of ["Mint", "Lime"]) {
      // eslint-disable-next-line no-await-in-loop -- one after the other, as the line sends them
      expect((await post(lineBody(parent.id, name, MAIN_PRICES))).status).toBe(201);
      // eslint-disable-next-line no-await-in-loop
      expect(await read(parent.id)).toEqual(parent);
    }
    expect(await prisma.product.count({ where: { parentProductId: parent.id } })).toBe(2);
    expect(Number(parent.currentStock)).toBe(7);
  });
});
