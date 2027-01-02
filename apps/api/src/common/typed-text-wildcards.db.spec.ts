/**
 * W-4072: text with `%`, `_` or a backslash stands for itself. Prisma runs an insensitive comparison as ILIKE, where
 * those are wildcards. Real Postgres, a throwaway `qa-*` tenant.
 */
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { ProductsService } from "../products/products.service";
import { findScanMatches } from "../products/scan-match";
import { nameHolder } from "../products/product-name-rules";
import { buildProductListWhere } from "../products/product-list-where";
import { effectiveCategoryWhere } from "../products/effective-category-where";
import { takeBackIncludes } from "../product-categories/label-writer";
import {
  buyerCategoryWhere,
  buyerSearchWhere,
  buyerWordsWhere,
} from "../buyer/buyer-catalog-where";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StorageService } from "../storage/storage.service";
import { AddonService } from "../billing/addon.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-4072 typed text is not a pattern — real Postgres", () => {
  const tenantCtx = new TenantContextService();
  let prisma: PrismaService;
  let service: ProductsService;
  let tenantId: string;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const slug = assertTestTenant(`qa-w4072-${randomUUID().slice(0, 8)}`, "typed-text-wildcards");
    tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    const no = jest.fn().mockResolvedValue(false);
    const none = jest.fn().mockResolvedValue(null);
    const module = await Test.createTestingModule({
      providers: [
        ProductsService,
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: {} },
        { provide: AddonService, useValue: { hasAddon: no } },
        { provide: SystemConfigService, useValue: { get: none } },
        { provide: EntitlementsService, useValue: { hasFlag: no } },
        entitlementAuthorityFromEntitlements,
        { provide: PlanCatalogService, useValue: { upgradeTargetForFlag: none } },
        { provide: FeatureOverrideService, useValue: { get: none } },
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: jest.fn() } },
      ],
    }).compile();
    service = module.get(ProductsService);
  });

  afterAll(async () => {
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.productCategory.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
    await prisma.$disconnect();
  });

  const inTenant = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
  const mk = async (name: string, over: Record<string, unknown> = {}): Promise<string> =>
    (
      await prisma.product.create({
        data: { tenantId, name, unit: "case", pricePerUnit: "1.00", ...over } as any,
      })
    ).id;

  it.each([
    ["Mint 20ct", "Mint 2%"],
    ["Gum XL", "Gum _L"],
  ])("a stored %s does not take the name %s", async (stored, typed) => {
    await mk(stored);
    const holder = await nameHolder(prisma as any, {
      tenantId,
      parentProductId: null,
      name: typed,
    });
    expect(holder).toBeNull();
  });

  it("a name with a backslash is found as taken, in any capitals", async () => {
    const id = await mk("Acme\\Bar");
    const holder = await nameHolder(prisma as any, {
      tenantId,
      parentProductId: null,
      name: "acme\\bar",
    });
    expect(holder?.id).toBe(id);
  });

  const scan = (code: string) => inTenant(() => findScanMatches(prisma.forTenant() as any, [code]));

  it.each(["sku", "unitSku", "barcode"])("a scan of AB_%s does not find ABX%s", async (col) => {
    await mk(`Scan ${col}`, { [col]: `ABX${col}` });
    expect((await scan(`AB_${col}`))?.product.name ?? null).toBeNull();
    expect((await scan(`abx${col}`.toUpperCase().toLowerCase()))?.product.name).toBe(`Scan ${col}`);
  });

  it("a scan of CD_2 does not find the barcode row CDX2", async () => {
    const id = await mk("Row code", {});
    await prisma.productBarcode.create({
      data: {
        tenantId,
        productId: id,
        code: "CDX2",
        level: "BOX",
        symbology: "CODE128",
        origin: "ENTERED",
      } as any,
    });
    expect((await scan("CD_2"))?.product.name ?? null).toBeNull();
    expect((await scan("cdx2"))?.product.name).toBe("Row code");
  });

  it("an import row is not skipped for a name it only matches as a pattern", async () => {
    await mk("Cola 100ml");
    const result = await inTenant(() =>
      service.importFromZoho({
        items: [{ name: "Cola 1%", unit: "case", pricePerUnit: "1.00" }],
      }),
    );
    expect(result).toMatchObject({ created: 1, skipped: 0, errors: [] });
  });

  it("a category shows its own products only", async () => {
    const own = await mk("Own category", { category: "Size_1" });
    await mk("Other category", { category: "SizeX1" });
    for (const where of [
      buildProductListWhere({ category: "size_1" } as any),
      effectiveCategoryWhere("size_1", tenantId),
      buyerCategoryWhere("size_1"),
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const rows = await prisma.product.findMany({ where: { tenantId, AND: [where] } as any });
      expect(rows.map((r) => r.id)).toEqual([own]);
    }
  });

  const names = async (where: object) =>
    (
      await prisma.product.findMany({
        where: { tenantId, AND: [where] } as any,
        orderBy: { name: "asc" },
      })
    ).map((r) => r.name);

  it.each([
    ["juice 2%", ["Juice 2%"]],
    ["100%", ["100% Juice"]],
    ["JU_1", ["Juice ju_1"]],
    ["juice\\bar", ["Juice\\Bar"]],
    ["juice 2", ["Juice 2%", "Juice 20ct"]],
  ])(
    "a search for %s finds what holds that text, for staff and in the shop (W-4084)",
    async (search, want) => {
      await prisma.product.deleteMany({ where: { tenantId, name: { contains: "Juice" } } });
      for (const name of [
        "Juice 2%",
        "Juice 20ct",
        "100% Juice",
        "1000 Juice",
        "Juice ju_1",
        "Juice juX1",
        "Juice\\Bar",
      ]) {
        // eslint-disable-next-line no-await-in-loop
        await mk(name);
      }
      expect(await names(buildProductListWhere({ search } as any, { tenantId }))).toEqual(want);
      expect(await names(buyerSearchWhere(search))).toEqual(want);
      expect(await names(buyerWordsWhere(search))).toEqual(want);
    },
  );

  it("a scanned code with _ finds that code in the list, not one that looks like it (W-4084)", async () => {
    await mk("List scan own", { sku: "LS_77" });
    await mk("List scan other", { sku: "LSX77" });
    const rowed = await mk("List scan row");
    const code = { level: "BOX", symbology: "CODE128", origin: "ENTERED" };
    for (const [productId, value] of [
      [rowed, "LR_88"],
      [await mk("List scan row other"), "LRX88"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await prisma.productBarcode.create({
        data: { tenantId, productId, code: value, ...code } as any,
      });
    }
    const found = (scanCode: string) =>
      names(buildProductListWhere({ scanCode } as any, { tenantId }));
    expect(await found("LS_77")).toEqual(["List scan own"]);
    expect(await found("LR_88")).toEqual(["List scan row"]);
  });

  it("undoing a category takes its label back unless a variant stands in that very category", async () => {
    const category = { data: { tenantId, name: "Size_1" } };
    const categoryId = (await prisma.productCategory.create(category)).id;
    const family = async (name: string, variantCategory: string) => {
      const id = await mk(name);
      await mk(`${name} 1`, { parentProductId: id, category: variantCategory });
      await prisma.productCategoryLabel.create({
        data: { tenantId, productId: id, categoryId, mode: "INCLUDE" },
      });
      return id;
    };
    const other = await family("Undo other", "SizeX1");
    const same = await family("Undo same", "size_1");
    await prisma.$transaction((tx) =>
      takeBackIncludes(tx, {
        tenantId,
        categoryId,
        productIds: [other, same],
        text: "Size_1",
        at: new Date(Date.now() + 60_000),
      }),
    );
    const left = await prisma.productCategoryLabel.findMany({ where: { tenantId, categoryId } });
    expect(left.map((l) => l.productId)).toEqual([same]);
  });
});
